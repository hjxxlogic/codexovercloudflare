"""Connect local Linux Agent accounts to a production CW IDE deployment, under their existing CW hostname."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import subprocess
import sys
import tempfile
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)


def run(*args, **kw):
    return subprocess.run(list(map(str, args)), check=True, **kw)


def as_user(user, *args, **kw):
    uid = pwd.getpwnam(user).pw_uid
    return run('sudo', '-n', '-Hu', user, 'env', f'XDG_RUNTIME_DIR=/run/user/{uid}',
               f'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus', *args, **kw)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('users', nargs='+')
    for name in ['state', 'agent-binary', 'web-bundle']:
        p.add_argument('--' + name, type=Path, required=True)
    p.add_argument('--cw-domain', required=True)
    p.add_argument('--accept-server-license-terms', action='store_true')
    p.add_argument('--defer-until-idle', action='store_true', help='Queue persistent per-user installers that wait for an idle Agent')
    a = p.parse_args()
    if not all(re.fullmatch(r'x[0-9]', user) for user in a.users):
        p.error('Expected local x0–x9 user names')
    users = sorted(set(a.users))
    a.state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if a.state.stat().st_mode & 0o077:
        p.error('Use a private provisioning state directory')
    if os.geteuid() == 0:
        p.error('Run as the ubuntu connector administrator')
    ids = {}
    for user in users:
        result = as_user(user, 'python3', '-c',
            'from pathlib import Path; import json; from urllib.parse import urlsplit; '
            'c=json.loads((Path.home()/".config/coc-agent/agent.json").read_text()); '
            'print(c["hostId"], urlsplit(c["relayUrl"]).hostname)', capture_output=True, text=True)
        host, relay = result.stdout.strip().split()
        if str(UUID(host)) != host or relay != a.cw_domain or host in ids.values():
            raise ValueError('Unexpected Agent configuration for ' + user)
        ids[user] = host
    build = json.loads(run(a.agent_binary, '--version', capture_output=True, text=True).stdout)
    digest = hashlib.sha256(a.agent_binary.read_bytes()).hexdigest()
    with tempfile.TemporaryDirectory(prefix='coc-ide-installer-') as tmp:
        stage = Path(tmp)
        for src, name in [(a.agent_binary, 'coc-agent'), (ROOT/'scripts/deploy-agent-remote.py','deploy-agent.py'),
                          (ROOT/'scripts/start-vscode-web.py','start-vscode-web.py'),
                          (ROOT/'scripts/install-ide-user.py','install-ide-user.py'),
                          (ROOT/'examples/coc-vscode@.service','coc-vscode@.service')]:
            shutil.copyfile(src, stage/name)
            (stage/name).chmod(0o644)
        stage.chmod(0o755)
        def local(user):
            if a.defer_until_idle:
                # Store public installer inputs under the target account. All Agent
                # and editor operations then run inside that user's systemd manager.
                defer = (ROOT/'scripts/queue-ide-user.py').read_bytes()
                as_user(user, 'python3', '-', stage, a.web_bundle.resolve(), ids[user], digest,
                        build['commit'], build['sourceDigest'],
                        *(['--accept-server-license-terms'] if a.accept_server_license_terms else []),
                        input=defer)
                return
            with (a.state/(user+'-local.log')).open('a') as log:
                as_user(user, 'python3', '-', stage, a.web_bundle.resolve(), ids[user], digest,
                        build['commit'], build['sourceDigest'],
                        *(['--accept-server-license-terms'] if a.accept_server_license_terms else []),
                        input=(ROOT/'scripts/install-ide-user.py').read_bytes(), stdout=log, stderr=subprocess.STDOUT)
            print(user, 'editor and Agent verified', flush=True)

        with ThreadPoolExecutor(max_workers=5) as pool:
            for job in [pool.submit(local, user) for user in users]:
                job.result()


if __name__ == '__main__':
    main()
