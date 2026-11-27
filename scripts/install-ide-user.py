"""Install and verify one user's IDE through deploy-ide-users.py. Run as the target user."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def main():
    stage, bundle = map(Path, sys.argv[1:3])
    host, digest, commit, source_digest = sys.argv[3:7]
    home = Path.home()
    if os.getuid() == 0:
        raise RuntimeError('Installer requires the target unprivileged account')
    def run(*args, **kw):
        return subprocess.run(list(map(str,args)), check=True, **kw)
    cfg = home/'.config/coc-agent/agent.json'
    config = json.loads(cfg.read_text())
    if config['hostId'] != host:
        raise RuntimeError('Agent identity changed')
    web_commit = json.loads((bundle/'product.json').read_text())['commit']
    web = home/'.vscode-server/bin'/web_commit
    if not web.exists():
        web.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=web.parent) as tmp:
            dest = Path(tmp)/'server'
            shutil.copytree(bundle, dest, symlinks=True)
            dest.rename(web)
    if not (web/'out/vs/code/browser/workbench/workbench.html').is_file():
        raise RuntimeError('Existing install at target commit lacks the browser workbench')
    units = home/'.config/systemd/user'
    unit = 'coc-vscode@' + host + '.service'
    for src, dest in [(stage/'coc-vscode@.service',units/'coc-vscode@.service'),
                      (stage/'start-vscode-web.py',home/'.local/lib/coc/start-vscode-web.py')]:
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        shutil.copyfile(src,dest)
    pin = units/(unit+'.d')/'web-version.conf'
    pin.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    settings = '[Service]\nEnvironment=COC_VSCODE_COMMIT=' + web_commit + '\n'
    if '--accept-server-license-terms' in sys.argv[7:]:
        settings += 'Environment=COC_VSCODE_ACCEPT_LICENSE=1\n'
    pin.write_text(settings)
    run('systemctl','--user','daemon-reload')
    binary = home/'.local/bin/coc-agent'
    spec = importlib.util.spec_from_file_location('deploy_agent', stage/'deploy-agent.py')
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    already = config.get('vscodeWeb') and helper.status(binary,'coc-agent.service')['build'].get('commit') == commit
    if not already:
        candidate = binary.with_name('coc-agent.ide-candidate')
        shutil.copyfile(stage/'coc-agent', candidate)
        while not helper.status(binary,'coc-agent.service')['idle']:
            print('Waiting for idle Agent',flush=True)
            time.sleep(30)
        if not config.get('vscodeWeb'):
            config = json.loads(cfg.read_text())
            config['vscodeWeb'] = True
            with tempfile.NamedTemporaryFile(dir=cfg.parent,mode='w',delete=False) as f:
                json.dump(config,f,indent=2)
            os.replace(f.name,cfg)
        run(sys.executable,stage/'deploy-agent.py','install','--service','coc-agent.service','--binary',binary,
            '--candidate',candidate,'--commit',commit,'--source-digest',source_digest,
            '--sha256',digest,'--verify-seconds','15')
    active = subprocess.run(['systemctl','--user','is-active','--quiet',unit]).returncode == 0
    run('systemctl','--user','start',unit)
    try:
        sock = f'/run/user/{os.getuid()}/coc-vscode-{host}/editor.sock'
        for _ in range(40):
            result = subprocess.run(['curl','--unix-socket',sock,'--max-time','3','-fsS',f'http://localhost/ide/{host}/'],
                                    capture_output=True)
            if result.returncode == 0 and b'workbench' in result.stdout:
                print('Verified workbench HTTP as UID',os.getuid(),flush=True)
                break
            time.sleep(1)
        else:
            raise RuntimeError('Editor workbench probe failed')
    finally:
        if not active:
            run('systemctl','--user','stop',unit)


if __name__ == '__main__':
    main()
