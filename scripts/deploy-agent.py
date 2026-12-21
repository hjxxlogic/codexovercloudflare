"""Deploy a Linux user-service Agent from verified CI or explicitly requested local builds."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import importlib.util
import io
import json
import pathlib
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import time
import uuid
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
_access_spec = importlib.util.spec_from_file_location('coc_cloudflare_access', ROOT / 'scripts/cloudflare_access.py')
_access = importlib.util.module_from_spec(_access_spec)
_access_spec.loader.exec_module(_access)
REQUIRED_JOBS = {'regression', 'sanitizers', 'windows-x64', 'linux-musl',
                 'linux-release (debian12, debian:12)', 'linux-release (ubuntu20.04, ubuntu:20.04)'}


def log(message):
    print(message, flush=True)


def curl(url, output=None):
    args = ['curl', '--fail', '--silent', '--show-error', '--compressed', '--location', '--retry', '0',
            '--retry-delay', '2', '--connect-timeout', '15', '--max-time', '300' if output else '60',
            '--max-filesize', str(512 * 1024 * 1024), '--user-agent', 'coc-deploy-agent/1', url]
    headers = _access.request_headers(url)
    if headers:
        args.remove('--location')
        args += ['--header', '@-', '--write-out', '\n%{http_code} %{content_type}']
    if output:
        # curl's internal retries rewind the output to the original offset, losing
        # progress after a reset. Retry in fresh processes so -C - resumes new bytes.
        args += ['--speed-limit', '1024', '--speed-time', '20',
                 '--continue-at', '-', '--output', str(output)]
    stalls = 0
    for attempt in range(24 if output else 4):
        before = output.stat().st_size if output and output.exists() else 0
        result = subprocess.run(args, capture_output=True, **({'input': headers} if headers else {}))
        if result.returncode == 0:
            if headers:
                payload, _, status = result.stdout.rpartition(b'\n')
                if not status.startswith(b'2') or b'text/html' in status.lower() and not url.endswith(('/', '.html')):
                    raise RuntimeError('Access login redirect or unexpected response; check shared service token and policy')
                return payload
            return result.stdout
        if not output:
            # stdout cannot be rewound by curl's built-in retries. Discard the
            # failed process's partial bytes instead of concatenating responses.
            if attempt < 3:
                log('Request interrupted; retrying without partial response bytes')
                time.sleep(2)
                continue
            break
        if output and result.returncode == 33:
            pathlib.Path(output).unlink(missing_ok=True)  # Server did not support Range.
        after = output.stat().st_size if output and output.exists() else 0
        stalls = stalls + 1 if after <= before else 0
        if stalls >= 3:
            break
        if attempt < 23:
            log('Download interrupted; resuming verified artifact from ' + str(after) + ' bytes')
            time.sleep(2)
    if result.stderr:
        log(result.stderr.decode(errors='replace').strip())
    raise subprocess.CalledProcessError(result.returncode, args)


def api(repository, path):
    gh = shutil.which('gh')
    if gh and subprocess.run([gh, 'auth', 'status', '--hostname', 'github.com'],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             timeout=20).returncode == 0:
        # gh owns credentials; never put tokens in argv or forward them to artifact mirrors.
        return json.loads(subprocess.check_output(
            [gh, 'api', '--hostname', 'github.com',
             'repos/' + repository + '/actions/' + path], timeout=60))
    return json.loads(curl('https://api.github.com/repos/' + repository + '/actions/' + path))


def check_run(run, commit):
    if run['head_sha'] != commit or run['path'] != '.github/workflows/checks.yml':
        raise RuntimeError('Actions run does not match the requested commit and checks workflow')
    if run['event'] not in ('push', 'workflow_dispatch'):
        raise RuntimeError('Only push or workflow_dispatch builds may be deployed')
    if run['status'] == 'completed' and run['conclusion'] != 'success':
        raise RuntimeError('Actions failed: ' + str(run['conclusion']) + ' ' + run['html_url'])
    return run['status'] == 'completed'


def check_jobs(jobs):
    by_name = {job['name']: job for job in jobs}
    if not REQUIRED_JOBS <= by_name.keys():
        raise RuntimeError('Actions is missing required platform or regression jobs')
    for name in REQUIRED_JOBS:
        if by_name[name]['conclusion'] != 'success':
            raise RuntimeError('Required Actions job did not pass: ' + name)


def push_source(repository, commit, remote_name='origin'):
    def git(*args):
        return subprocess.check_output(['git', *args], cwd=ROOT, text=True).strip()

    if git('status', '--porcelain'):
        raise RuntimeError('Commit all source changes before --push; working tree must be clean')
    if git('rev-parse', 'HEAD') != commit:
        raise RuntimeError('--push requires the current HEAD commit')
    branch = git('symbolic-ref', '--quiet', '--short', 'HEAD')
    origin = git('remote', 'get-url', '--push', remote_name)
    expected = {'git@github.com:' + repository, 'git@github.com:' + repository + '.git',
                'https://github.com/' + repository, 'https://github.com/' + repository + '.git'}
    if origin not in expected:
        raise RuntimeError('Push remote URL does not match the requested GitHub repository')
    log('Pushing source commit ' + commit + ' on branch ' + branch)
    subprocess.run(['git', 'push', remote_name, 'HEAD:refs/heads/' + branch], cwd=ROOT, check=True)


def wait_run(repository, commit, run_id, timeout):
    deadline = time.monotonic() + timeout
    previous = None
    jobs = []
    next_jobs = 0
    while time.monotonic() < deadline:
        if run_id is None:
            runs = api(repository, 'workflows/checks.yml/runs?head_sha=' + commit + '&per_page=20')
            candidates = [r for r in runs['workflow_runs'] if r['event'] in ('push', 'workflow_dispatch')]
            if candidates:
                run_id = candidates[0]['id']
        if run_id is not None:
            run = api(repository, 'runs/' + str(run_id))
            complete = check_run(run, commit)
            if complete or time.monotonic() >= next_jobs:
                jobs = api(repository, 'runs/' + str(run_id) + '/jobs?per_page=100')['jobs']
                next_jobs = time.monotonic() + 300
            summary = ', '.join(j['name'] + ':' + (j['conclusion'] or j['status']) for j in jobs)
            if summary != previous:
                log(run['html_url'] + '\n' + summary)
                previous = summary
            if complete:
                check_jobs(jobs)
                return run, jobs
        time.sleep(60)
    raise RuntimeError('Timed out waiting for matching successful GitHub Actions')


def checked_member(name):
    path = pathlib.PurePosixPath(name)
    if path.is_absolute() or '..' in path.parts:
        raise RuntimeError('Unsafe path in build artifact')


def unpack_artifact(archive, digest, commit, output, program='coc-agent'):
    if program not in ('coc-agent', 'coc-client'):
        raise ValueError('Unsupported deployment program')
    if digest != 'sha256:' + hashlib.sha256(archive.read_bytes()).hexdigest():
        raise RuntimeError('Artifact SHA256 does not match GitHub metadata')
    with zipfile.ZipFile(archive) as bundle:
        names = bundle.namelist()
        if len(set(names)) != len(names):
            raise RuntimeError('Duplicate artifact members')
        for name in names:
            checked_member(name)
        if sum(info.file_size for info in bundle.infolist()) > 512 * 1024 * 1024:
            raise RuntimeError('Artifact contents exceed size limit')
        manifest = json.loads(bundle.read('index.json'))
        if manifest['commit'] != commit or manifest['protocol'] != 1:
            raise RuntimeError('Artifact manifest has the wrong source commit or protocol')
        name = 'coc-' + manifest['version'] + '-linux-x86_64-musl.tar.gz'
        checked_member(name)
        if name not in manifest['files']:
            raise RuntimeError('Musl package missing from manifest')
        hashes = dict(line.split('  ', 1)[::-1] for line in
                      bundle.read('SHA256SUMS').decode().splitlines())
        package = bundle.read(name)
        if hashlib.sha256(package).hexdigest() != hashes.get(name):
            raise RuntimeError('Package SHA256 mismatch')
    with tarfile.open(fileobj=io.BytesIO(package), mode='r:gz') as bundle:
        members = bundle.getmembers()
        for member in members:
            checked_member(member.name)
            if not (member.isfile() or member.isdir()):
                raise RuntimeError('Links and special files are not allowed in Agent packages')
        agents = [m for m in members if pathlib.PurePosixPath(m.name).name == program]
        if len(agents) != 1 or not agents[0].isfile() or agents[0].size > 256 * 1024 * 1024:
            raise RuntimeError('Expected exactly one bounded Agent executable')
        binary = output / program
        binary.write_bytes(bundle.extractfile(agents[0]).read())
        binary.chmod(0o700)
    return manifest, binary


def install_client(source, destination, manifest):
    """Replace a local CLI from the same verified CI archive; running CLIs keep their inode."""
    destination = pathlib.Path(destination)
    if destination.is_symlink() or not destination.is_file():
        raise RuntimeError('Client destination must be an existing regular file')
    def verify(path):
        build = json.loads(subprocess.check_output([str(path), '--version'], timeout=20))
        if any(build.get(key) != manifest[key] for key in
               ('commit', 'sourceDigest', 'version', 'protocol')) or build.get('dirty') is not False:
            raise RuntimeError('Client identity does not match verified artifact')
    verify(source)
    metadata = destination.stat()
    if metadata.st_uid != os.geteuid():
        raise RuntimeError('Client must be owned by the deploying user')
    suffix = uuid.uuid4().hex
    backup = destination.with_name(destination.name + '.backup-' + suffix)
    candidate = destination.with_name(destination.name + '.candidate-' + suffix)
    shutil.copy2(destination, backup)
    try:
        shutil.copyfile(source, candidate)
        candidate.chmod(metadata.st_mode & 0o777)
        verify(candidate)
        candidate.replace(destination)
        try:
            verify(destination)
        except Exception:
            shutil.copy2(backup, candidate)
            candidate.replace(destination)
            raise
    finally:
        candidate.unlink(missing_ok=True)
    return {'binary': str(destination), 'backup': str(backup),
            'sha256': hashlib.sha256(destination.read_bytes()).hexdigest()}


def user_python(user):
    import pwd
    uid = pwd.getpwnam(user).pw_uid
    if uid == 0:
        raise ValueError('Expected an unprivileged user service')
    runtime = f'/run/user/{uid}'
    return ['sudo', '-n', '-Hu', user, 'env', 'XDG_RUNTIME_DIR=' + runtime,
            'DBUS_SESSION_BUS_ADDRESS=unix:path=' + runtime + '/bus', '/usr/bin/python3', '-I']


def remote(host, operation, args, candidate='', sha256='', source_digest=''):
    command = ['python3', '-', operation, '--binary', args.binary, '--service', args.service,
               '--commit', args.commit, '--candidate', candidate, '--sha256', sha256,
               '--source-digest', source_digest, '--verify-seconds', str(args.verify_seconds)]
    if getattr(args, 'long_task_history', False):
        command += ['--long-task-history']
    if args.allow_restart_active:
        command += ['--allow-restart-active']
    if getattr(args, 'recover_stopped_evidence', None):
        command += ['--recover-stopped-evidence', str(args.recover_stopped_evidence.resolve()),
                    '--database', str(args.database.resolve())]
    if getattr(args, 'allow_uncommitted', False) and getattr(args, 'local_build', False):
        command += ['--allow-uncommitted']
    local = getattr(args, 'local', False)
    if local:
        invocation = [sys.executable, str(ROOT / 'scripts/deploy-agent-remote.py'), *command[2:]]
    elif getattr(args, 'local_user', None):
        invocation = [*user_python(args.local_user), *command[1:]]
    else:
        invocation = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
                      '-o', 'ServerAliveInterval=15', host, shlex.join(command)]
    result = subprocess.run(invocation, text=True, capture_output=True,
                            timeout=args.verify_seconds + 180,
                            **({} if local else {'input': (ROOT / 'scripts/deploy-agent-remote.py').read_text()}))
    if result.stderr:
        log(result.stderr.strip())
    if result.returncode:
        raise RuntimeError('Remote ' + operation + ' failed: ' + result.stdout.strip())
    return json.loads(result.stdout)


def stage_candidate(args, binary, candidate):
    if getattr(args, 'local_user', None):
        # Create the file as the target account, without granting access to the CI directory.
        stage = """import os, shutil, sys
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o700)
with os.fdopen(fd, 'wb') as out:
    shutil.copyfileobj(sys.stdin.buffer, out)
    out.flush()
    os.fsync(out.fileno())
"""
        with binary.open('rb') as source:
            subprocess.run([*user_python(args.local_user), '-c', stage, candidate],
                           stdin=source, check=True)
    elif args.local:
        descriptor = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o700)
        with os.fdopen(descriptor, 'wb') as output, binary.open('rb') as source:
            shutil.copyfileobj(source, output)
            output.flush()
            os.fsync(output.fileno())
    else:
        subprocess.run(['scp', '-q', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15',
                        str(binary), args.ssh + ':' + candidate], check=True)


def prepare_local_build(commit, output, allow_uncommitted=False):
    metadata = lambda: json.loads(subprocess.check_output(
        [sys.executable, 'scripts/build-metadata.py'], cwd=ROOT))
    before = metadata()
    if before['commit'] != commit or (before['dirty'] and not allow_uncommitted):
        raise RuntimeError('Local deployment requires clean HEAD matching --commit')
    output.mkdir(parents=True, exist_ok=True)
    subprocess.run(['cmake', '-S', '.', '-B', 'build', '-DCMAKE_BUILD_TYPE=Release'], cwd=ROOT, check=True)
    subprocess.run(['cmake', '--build', 'build', '-j', '2'], cwd=ROOT, check=True)
    subprocess.run(['ctest', '--test-dir', 'build', '-R', '^native-terminal$', '--output-on-failure'], cwd=ROOT, check=True)
    source = ROOT / 'build/coc-agent'
    build = json.loads(subprocess.check_output([str(source), '--version'], cwd=ROOT))
    after = metadata()
    if after != before or any(build.get(key) != before[key] for key in
                             ('commit', 'sourceDigest', 'protocol', 'dirty', 'target')):
        raise RuntimeError('Local build identity changed or does not match compiled Agent')
    candidate = output / 'coc-agent'
    shutil.copyfile(source, candidate)
    candidate.chmod(0o700)
    return before, candidate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repository', default='hjxxlogic/codexovercloudflare')
    parser.add_argument('--commit', help='Git revision; defaults to HEAD')
    parser.add_argument('--run-id', type=int)
    parser.add_argument('--local-build', action='store_true', help='Explicit local compilation without GitHub Actions; requires --local or --local-user')
    parser.add_argument('--recover-stopped-evidence', type=pathlib.Path,
                        help='Local maintenance recovery using the failed deployment’s saved idle preflight')
    parser.add_argument('--database', type=pathlib.Path)
    parser.add_argument('--allow-uncommitted', action='store_true',
                        help='Explicitly deploy uncommitted source with its dirty identity; requires --local-build')
    parser.add_argument('--push', action='store_true', help='Push clean HEAD to origin before waiting for CI')
    parser.add_argument('--push-remote', default='origin', help='Git remote for --push; its URL must match --repository')
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--ssh', help='SSH alias or user@host')
    target.add_argument('--local-user', help='Deploy a CI Agent as another local user via sudo')
    target.add_argument('--local', action='store_true', help='Deploy the current user service on this machine without SSH')
    parser.add_argument('--also-local-user', action='append', default=[],
                        help='After verifying --local, deploy the same CI build to this user at ~/.local/bin/coc-agent')
    parser.add_argument('--binary', required=True, help='Absolute Agent binary path')
    parser.add_argument('--first-install', action='store_true',
                        help='Install a CI binary at a new path before Agent login and user service setup')
    parser.add_argument('--client-binary', type=pathlib.Path,
                        help='Also install the paired CLI at this existing local path (CI/local only)')
    parser.add_argument('--service', default='coc-agent.service', help='Existing systemd user service')
    parser.add_argument('--timeout', type=int, default=2400, help='Seconds to wait for CI')
    parser.add_argument('--idle-timeout', type=int, default=1800)
    parser.add_argument('--verify-seconds', type=int, default=120)
    parser.add_argument('--allow-restart-active', action='store_true',
                        help='Explicitly allow stopping running sessions during installation')
    parser.add_argument('--long-task-history', action='store_true',
                        help='Raise local Agent history budgets for long tasks during idle installation')
    parser.add_argument('--apply', action='store_true', help='Install; otherwise only prepare and inspect')
    parser.add_argument('--output', type=pathlib.Path, default=ROOT / '.local/deploy-agent')
    args = parser.parse_args()
    if args.long_task_history and (not args.local or args.also_local_user or args.first_install
                                   or args.recover_stopped_evidence or args.allow_restart_active):
        parser.error('--long-task-history requires one idle --local service')
    if args.also_local_user:
        if (not args.local or args.local_build or args.first_install or args.recover_stopped_evidence
                or args.client_binary or len(set(args.also_local_user)) != len(args.also_local_user)):
            parser.error('--also-local-user requires a regular --local CI deployment and distinct accounts')
        import pwd
        for user in args.also_local_user:
            if (not re.fullmatch(r'[a-z_][a-z0-9_-]*', user) or
                    pwd.getpwnam(user).pw_uid in (0, os.getuid())):
                parser.error('Additional targets must be distinct non-root accounts')
    if args.local_user and not re.fullmatch(r'[a-z_][a-z0-9_-]*', args.local_user):
        parser.error('Invalid local user')
    if args.client_binary and (not args.local or not args.client_binary.is_absolute()):
        parser.error('--client-binary requires --local and an absolute path')
    if args.first_install and (args.local_build or args.client_binary or args.recover_stopped_evidence
                               or args.allow_restart_active):
        parser.error('--first-install requires a CI Agent artifact and an unused target')
    if args.allow_uncommitted and not args.local_build:
        parser.error('--allow-uncommitted requires --local-build')
    if args.local_build and (not (args.local or args.local_user) or args.push or args.run_id):
        parser.error('--local-build requires --local or --local-user and forbids --push / --run-id')
    if args.recover_stopped_evidence and (not args.local or not args.database):
        parser.error('Stopped recovery requires --local and --database')
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', args.repository):
        parser.error('Invalid repository')
    if args.ssh and not re.fullmatch(r'[\w][\w.@-]*', args.ssh):
        parser.error('Invalid SSH target')
    if not re.fullmatch(r'[\w][\w.-]*', args.push_remote):
        parser.error('Invalid push remote')
    if not re.fullmatch(r'/[\w./-]+', args.binary) or '..' in pathlib.PurePosixPath(args.binary).parts:
        parser.error('Use a plain absolute binary path without traversal or shell syntax')
    if not re.fullmatch(r'[\w][\w.-]*\.service', args.service):
        parser.error('Invalid user service name')
    if min(args.timeout, args.idle_timeout, args.verify_seconds) <= 0:
        parser.error('Timeouts must be positive')
    args.commit = subprocess.check_output(['git', 'rev-parse', '--verify', '--end-of-options',
                                           (args.commit or 'HEAD') + '^{commit}'], cwd=ROOT, text=True).strip()
    if not re.fullmatch(r'[0-9a-f]{40}', args.commit):
        parser.error('Expected a full source commit')
    if args.push:
        push_source(args.repository, args.commit, args.push_remote)
    if args.local_build:
        run, jobs, artifact = None, [], None
        source = json.loads(subprocess.check_output([sys.executable, 'scripts/build-metadata.py'], cwd=ROOT))
        output = args.output.resolve() / ('local-' + args.commit + '-' + source['sourceDigest'][:12])
        manifest, binary = prepare_local_build(args.commit, output, args.allow_uncommitted)
    else:
        run, jobs = wait_run(args.repository, args.commit, args.run_id, args.timeout)
        output = args.output.resolve() / str(run['id'])
        output.mkdir(parents=True, exist_ok=True)
        artifacts = api(args.repository, 'runs/' + str(run['id']) + '/artifacts?per_page=100')['artifacts']
        matches = [a for a in artifacts if a['name'] == 'linux-musl' and not a['expired']]
        if len(matches) != 1 or not re.fullmatch(r'sha256:[0-9a-f]{64}', matches[0].get('digest') or ''):
            raise RuntimeError('Expected exactly one unexpired musl artifact with a GitHub SHA256 digest')
        artifact = matches[0]
        archive = output / 'linux-musl.zip'
        if not archive.exists() or 'sha256:' + hashlib.sha256(archive.read_bytes()).hexdigest() != artifact['digest']:
            temporary = archive.with_suffix('.part')
            # Public artifact resolver; the downloaded bytes must match GitHub's independent digest.
            curl('https://nightly.link/' + args.repository + '/actions/artifacts/' + str(artifact['id']) + '.zip', temporary)
            if 'sha256:' + hashlib.sha256(temporary.read_bytes()).hexdigest() != artifact['digest']:
                raise RuntimeError('Downloaded artifact SHA256 mismatch')
            temporary.replace(archive)
        manifest, binary = unpack_artifact(archive, artifact['digest'], args.commit, output)
    def deploy(target):
        destination = output if not target.local_user or not args.also_local_user else output / target.local_user
        destination.mkdir(parents=True, exist_ok=True)
        install_verified(target, destination, binary, manifest, run, jobs, artifact)

    deploy(args)
    if args.also_local_user:
        def additional(user):
            account = pwd.getpwnam(user)
            target = argparse.Namespace(**vars(args))
            target.local, target.local_user = False, user
            target.binary = str(pathlib.Path(account.pw_dir) / '.local/bin/coc-agent')
            deploy(target)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(additional, args.also_local_user))


def install_verified(args, output, binary, manifest, run, jobs, artifact):
    binary_hash = hashlib.sha256(binary.read_bytes()).hexdigest()
    if artifact:
        archive = binary.parent / 'linux-musl.zip'
    evidence = {'run': run, 'jobs': jobs, 'artifact': artifact, 'manifest': manifest,
                'localBuild': args.local_build, 'ciVerified': not args.local_build,
                'binarySha256': binary_hash, 'ssh': args.ssh, 'local': args.local,
                'localUser': args.local_user, 'binary': args.binary, 'applied': False}

    def save():
        (output / 'deployment.json').write_text(json.dumps(evidence, indent=2) + '\n')

    save()
    status = remote(args.ssh, 'first-status' if args.first_install else 'status', args)
    evidence['before'] = status
    save()
    log(('Verified local build (CI skipped by explicit request). Target: ' if args.local_build else
         'Verified CI artifact. Target: ') + json.dumps(status))
    if not args.apply:
        log('Prepared only; use --apply to install. Evidence: ' + str(output / 'deployment.json'))
        return
    deadline = time.monotonic() + args.idle_timeout
    while not args.first_install and not status['idle'] and not args.allow_restart_active:
        if time.monotonic() >= deadline:
            raise RuntimeError('Agent still has active or unconfirmed work; nothing installed')
        log('Waiting for Agent sessions/readers/requests to finish; no restart performed')
        time.sleep(20)
        status = remote(args.ssh, 'status', args)
    candidate = args.binary + '.candidate-' + args.commit[:12] + '-' + uuid.uuid4().hex[:8]
    if not args.first_install:
        log('Installing verified candidate; checking the new service for ' + str(args.verify_seconds) + ' seconds')
    try:
        stage_candidate(args, binary, candidate)
        evidence['installation'] = remote(args.ssh, 'first-install' if args.first_install else 'install',
                                          args, candidate, binary_hash, manifest['sourceDigest'])
        evidence['applied'] = True
        if args.client_binary:
            if args.local_build:
                client = ROOT / 'build/coc-client'
            else:
                _, client = unpack_artifact(archive, artifact['digest'], args.commit, output, 'coc-client')
            evidence['client'] = install_client(client, args.client_binary, manifest)
    except Exception as error:
        evidence['error'] = str(error)
        raise
    finally:
        save()
    if args.first_install:
        log('Verified binary installed. Complete Agent login and user service setup separately.')
    log('Evidence: ' + str(output / 'deployment.json'))


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, subprocess.SubprocessError, OSError, ValueError, KeyError,
            zipfile.BadZipFile, tarfile.TarError) as error:
        sys.exit('Deploy failed: ' + str(error))
