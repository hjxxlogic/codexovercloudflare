"""Install the stable Microsoft web workbench for one CW Agent, as its Linux user."""
import argparse
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit


def replace(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
    os.replace(f.name, path)


def release():
    arch = {'x86_64': 'x64', 'aarch64': 'arm64'}.get(platform.machine())
    if not arch:
        raise ValueError('Unsupported Linux architecture')
    url = f'https://update.code.visualstudio.com/api/update/server-linux-{arch}-web/stable/latest'
    with urllib.request.urlopen(url, timeout=30) as response:
        data = json.loads(response.read(65536))
    if not (re.fullmatch('[0-9a-f]{40}', data['version'])
            and re.fullmatch('[0-9a-f]{64}', data['sha256hash'])
            and urlsplit(data['url']).scheme == 'https'):
        raise ValueError('Invalid Microsoft release metadata')
    return data


def install(builds, data):
    commit = data['version']
    dest = builds / commit
    builds.mkdir(parents=True, exist_ok=True)
    if not dest.exists():
        with tempfile.TemporaryDirectory(dir=builds) as tmp:
            archive = Path(tmp) / 'download'
            digest = hashlib.sha256()
            with urllib.request.urlopen(data['url'], timeout=45) as source, archive.open('wb') as out:
                if urlsplit(source.url).scheme != 'https':
                    raise ValueError('Expected HTTPS download')
                deadline = time.monotonic() + 300
                while chunk := source.read(1024 * 1024):
                    if time.monotonic() > deadline:
                        raise TimeoutError("Microsoft download timed out")
                    out.write(chunk)
                    digest.update(chunk)
                    if out.tell() > 1024 * 1024 * 1024:
                        raise ValueError('Download exceeded size limit')
            if digest.hexdigest() != data['sha256hash']:
                raise ValueError('Microsoft archive checksum mismatch')
            staged = Path(tmp) / 'server'
            staged.mkdir()
            subprocess.run(['/bin/tar', '-xzf', archive, '--strip-components=1',
                            '--no-same-owner', '-C', staged], check=True)
            if (json.loads((staged / 'product.json').read_text())['commit'] != commit
                    or not (staged / 'out/vs/code/browser/workbench/workbench.html').is_file()
                    or not os.access(staged / 'bin/code-server', os.X_OK)):
                raise ValueError('Archive lacks the requested web workbench')
            staged.rename(dest)
    return dest


def activate(host, assets, build):
    units = Path.home() / '.config/systemd/user'
    unit = f'coc-vscode@{host}.service'
    override = units / (unit + '.d') / 'zz-coc-web.conf'
    template = units / 'coc-vscode@.service'
    if not template.exists():
        replace(template, (assets / 'service').read_bytes())
    settings = ('[Service]\nExecStart=\nExecStart=/usr/bin/python3 %h/.local/lib/coc/ide-setup/launcher\n'
                f'Environment=COC_VSCODE_WEB_BUILD={build.name}\nEnvironment=COC_VSCODE_ACCEPT_LICENSE=1\n').encode()
    previous = override.read_bytes() if override.exists() else None
    def ctl(*args, check=True):
        return subprocess.run(['/usr/bin/systemctl', '--user', *args], check=check, timeout=45)
    active = ctl('is-active', '--quiet', unit, check=False).returncode == 0
    try:
        replace(override, settings)
        ctl('daemon-reload')
        ctl('restart' if active and previous != settings else 'start', unit)
        sock = Path(os.environ['XDG_RUNTIME_DIR']) / ('coc-vscode-' + host) / 'editor.sock'
        for _ in range(30):
            result = subprocess.run(['/usr/bin/curl', '-fsS', '--max-time', '2', '--unix-socket',
                                     sock, f'http://localhost/ide/{host}/'], capture_output=True)
            if result.returncode == 0 and build.name.encode() in result.stdout and b'workbench' in result.stdout:
                return
            time.sleep(.5)
        raise RuntimeError('Editor did not serve the installed workbench')
    except Exception:
        if previous is None:
            override.unlink(missing_ok=True)
        else:
            replace(override, previous)
        ctl('daemon-reload')
        ctl('restart' if active else 'stop', unit)
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('host', type=str)
    parser.add_argument('--accept-server-license-terms', action='store_true', required=True)
    args = parser.parse_args()
    if not re.fullmatch('[a-zA-Z0-9_-]{1,100}', args.host) or os.getuid() == 0:
        parser.error('Expected an unprivileged Linux user and a valid Agent ID')
    os.umask(0o077)
    assets = Path(__file__).resolve().parent
    try:
        data = release()
        build = install(Path.home() / '.local/share/coc/vscode-web', data)
        activate(args.host, assets, build)
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
