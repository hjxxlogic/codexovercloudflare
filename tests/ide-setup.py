"""Exercise the Agent's embedded installer using isolated releases and a simulated user service."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('setup', Path(__file__).resolve().parents[1] /
                                              'scripts/manage-vscode-web.py')
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class Installer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.commit = 'a' * 40
        self.assets = self.home / 'assets'
        self.assets.mkdir()
        (self.assets / 'service').write_text('template')
        self.unit = 'coc-vscode@host.service'
        self.override = self.home / '.config/systemd/user' / (self.unit + '.d') / 'zz-coc-web.conf'
        self.build = self.home / self.commit

    def test_verified_install_and_retry(self):
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode='w:gz') as tar:
            for path, data in [('bin/code-server', b'executable'), ('product.json', json.dumps(
                    {'commit': self.commit}).encode()), ('out/vs/code/browser/workbench/workbench.html', b'html')]:
                item = tarfile.TarInfo('server/' + path)
                item.mode, item.size = 0o755, len(data)
                tar.addfile(item, io.BytesIO(data))
        data = archive.getvalue()
        metadata = dict(url='https://example.test/archive', version=self.commit,
                        sha256hash=hashlib.sha256(data).hexdigest())
        def download(url, timeout):
            reply = io.BytesIO(data)
            reply.url = url
            return reply
        with patch.object(setup.urllib.request, 'urlopen', side_effect=download) as fetch:
            with self.assertRaisesRegex(ValueError, 'checksum'):
                setup.install(self.home, dict(metadata, sha256hash='0' * 64))
            self.assertFalse(self.build.exists())
            self.assertEqual(setup.install(self.home, metadata), self.build)
            self.assertEqual(setup.install(self.home, metadata), self.build)
            self.assertEqual(fetch.call_count, 2)

    def activate(self, active, healthy):
        commands = []
        def run(args, **kwargs):
            if args[0].endswith('curl'):
                return subprocess.CompletedProcess(args, 0, (self.commit + ' workbench').encode() if healthy else b'')
            operation = args[2]
            commands.append(operation)
            return subprocess.CompletedProcess(args, int(operation == 'is-active' and not active))
        with patch.object(Path, 'home', return_value=self.home), patch.dict(os.environ, XDG_RUNTIME_DIR=str(self.home)), \
                patch.object(setup.time, 'sleep'), patch.object(setup.subprocess, 'run', side_effect=run):
            setup.activate('host', self.assets, self.build)
        return commands

    def test_activation_and_upgrade(self):
        self.assertIn('start', self.activate(False, True))
        self.assertIn(self.commit, self.override.read_text())
        self.assertNotIn('restart', self.activate(True, True))
        self.override.write_text('old')
        self.assertIn('restart', self.activate(True, True))

    def test_restore_on_failed_upgrade(self):
        self.override.parent.mkdir(parents=True)
        self.override.write_text('old')
        with self.assertRaisesRegex(RuntimeError, 'did not serve'):
            self.activate(True, False)
        self.assertEqual(self.override.read_text(), 'old')


if __name__ == '__main__':
    unittest.main()
