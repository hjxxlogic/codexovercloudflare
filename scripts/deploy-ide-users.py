"""Connect local Linux Agent accounts to a production CW IDE deployment, using ubuntu's credentials."""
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
import time
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)


def run(*args, **kw):
    return subprocess.run(list(map(str, args)), check=True, **kw)


def as_user(user, *args, **kw):
    uid = pwd.getpwnam(user).pw_uid
    return run('sudo', '-n', '-Hu', user, 'env', f'XDG_RUNTIME_DIR=/run/user/{uid}',
               f'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus', *args, **kw)


def atomic_write(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp.write(data)
    os.replace(temp.name, path)


def root_file(path, data, mode):
    with tempfile.NamedTemporaryFile() as f:
        f.write(data)
        f.flush()
        run('sudo', '-n', 'install', '-D', '-m', mode, f.name, path)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('users', nargs='+')
    for name in ['state', 'token', 'agent-binary', 'web-bundle']:
        p.add_argument('--' + name, type=Path, required=True)
    for name in ['account','zone','worker','team','cw-domain','ide-domain']:
        p.add_argument('--' + name, required=True)
    p.add_argument('--accept-server-license-terms', action='store_true')
    p.add_argument('--defer-until-idle', action='store_true', help='Queue persistent per-user installers that wait for an idle Agent')
    p.add_argument('--resume-local', action='store_true', help='Resume the local Agent installation after cloud setup')
    p.add_argument('--bindings-state', type=Path, required=True)
    a = p.parse_args()
    if not all(re.fullmatch(r'x[0-9]', user) for user in a.users):
        p.error('Expected local x0–x9 user names')
    users = sorted(set(a.users))
    a.state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if a.state.stat().st_mode & 0o077:
        p.error('Use a private provisioning state directory')
    if os.geteuid() == 0:
        p.error('Run as the ubuntu connector administrator')
    for unit in ['service','socket']:
        name = 'coc-ide-origin@.' + unit
        root_file('/etc/systemd/system/' + name, (ROOT/'examples'/name).read_bytes(), '0644')
    run('sudo', '-n', 'systemctl', 'daemon-reload')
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
    origins = [f'coc-{user}-origin.{a.zone}' for user in users]

    def cloud(user):
        state = a.state/user
        cmd = [sys.executable, 'scripts/provision-ide-origin.py', '--account', a.account, '--zone', a.zone,
               '--origin', f'coc-{user}-origin.{a.zone}', '--dns-token-file', a.token, '--access-token-file', a.token,
               '--state', state, '--publish', '--cw-domain', a.cw_domain, '--ide-domain', a.ide_domain,
               '--label', user, '--agent-id', ids[user], '--socket', f'/run/coc-ide-origin/{user}.sock',
               '--team', a.team, '--worker', a.worker, '--bindings-state', a.bindings_state,
               '--waf-origins', *origins, '--stage-bindings']
        with (a.state/(user+'-cloud.log')).open('a') as log:
            run(*cmd, stdout=log, stderr=subprocess.STDOUT)
        connector = Path.home()/'.config/coc-ide'/(user+'-tunnel.token')
        atomic_write(connector, json.loads((state/'connector.json').read_text()).encode())
        name = 'coc-ide-tunnel-' + user + '.service'
        unit = (f'[Unit]\nDescription=CoC {user} IDE Cloudflare connector\nAfter=network-online.target\n'
                f'[Service]\nExecStart=/usr/local/bin/cloudflared tunnel --no-autoupdate run --token-file {connector}\n'
                'Restart=on-failure\nRestartSec=10\nUMask=0077\n[Install]\nWantedBy=default.target\n')
        atomic_write(Path.home()/'.config/systemd/user'/name, unit.encode())
        run('systemctl', '--user', 'daemon-reload')
        run('systemctl', '--user', 'enable', '--now', name, capture_output=True)
        print(user, 'protected TLS hostname and connector ready', flush=True)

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
            uid = pwd.getpwnam(user).pw_uid
            sock = f'/run/user/{uid}/coc-vscode-{ids[user]}/editor.sock'
            root_file(f'/etc/coc-ide-origin/{user}.conf', f'IDE_SOCKET={sock}\n'.encode(), '0644')
            run('sudo', '-n', 'systemctl', 'enable', '--now', f'coc-ide-origin@{user}.socket', capture_output=True)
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

        # Create the shared WAF rule once before concurrent provisioning.
        with ThreadPoolExecutor(max_workers=5) as pool:
            local_jobs = [pool.submit(local, user) for user in users]
            if not a.resume_local:
                with ThreadPoolExecutor(max_workers=4) as net:
                    first = net.submit(cloud, users[0])
                    while not first.done():
                        path = a.state/(users[0]+'-cloud.log')
                        if path.exists() and 'Confirmed origin WAF rule' in path.read_text():
                            break
                        time.sleep(1)
                    jobs = [first] + [net.submit(cloud, user) for user in users[1:]]
                    for job in jobs:
                        job.result()
            for job in local_jobs:
                job.result()
    if not a.resume_local:
        run('node','node_modules/wrangler/bin/wrangler.js','secret','bulk',a.bindings_state,'--name',a.worker)
        print('Published Agent routes', flush=True)


if __name__ == '__main__':
    main()
