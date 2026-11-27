"""Queue one requested user installation, preserving the running Agent until idle."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

if os.getuid() == 0:
    raise RuntimeError('Run in the target user account')
stage, bundle = map(Path, sys.argv[1:3])
host, digest, commit, source_digest = sys.argv[3:7]
home = Path.home()
dest = home/'.local/share/coc/ide-install'/commit
dest.mkdir(mode=0o700, parents=True, exist_ok=True)
for path in stage.iterdir():
    shutil.copyfile(path,dest/path.name)
version = json.loads((bundle/'product.json').read_text())['commit']
web = home/'.vscode-server/bin'/version
if not web.exists():
    web.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=web.parent) as tmp:
        shutil.copytree(bundle,Path(tmp)/'server',symlinks=True)
        (Path(tmp)/'server').rename(web)
marker = dest/'verified'
unit = home/'.config/systemd/user/coc-ide-install-when-idle.service'
license_arg = ' --accept-server-license-terms' if '--accept-server-license-terms' in sys.argv[7:] else ''
# These paths/identifiers come from the local account database and verified artifacts.
unit.write_text(f'[Unit]\nDescription=Enable CoC IDE when Agent is idle\nAfter=coc-agent.service\n'
                f'ConditionPathExists=!{marker}\n[Service]\nType=oneshot\nTimeoutStartSec=infinity\n'
                f'ExecStart=/usr/bin/python3 {dest}/install-ide-user.py {dest} {web} '
                f'{host} {digest} {commit} {source_digest}{license_arg}\n'
                f'ExecStartPost=/usr/bin/touch {marker}\nRestart=on-failure\nRestartSec=30\n'
                '[Install]\nWantedBy=default.target\n')
subprocess.run(['systemctl','--user','daemon-reload'],check=True)
subprocess.run(['systemctl','--user','enable','--now','--no-block',unit.name],check=True)
print('Queued idle-only update for',home.name)
