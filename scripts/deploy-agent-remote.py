"""Remote helper for deploy-agent.py; run over SSH stdin, never read Agent credentials."""
import argparse
import datetime
import fcntl
import hashlib
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import time
import tempfile


def execute(args):
    return subprocess.check_output(args, text=True, timeout=40).strip()


def service(action, name):
    return execute(['systemctl', '--user', action, name])


def status(binary, name):
    pid = int(execute(['systemctl', '--user', 'show', name, '--property=MainPID', '--value']))
    if not pid or service('is-active', name) != 'active':
        raise RuntimeError('Target Agent user service is not running')
    executable = pathlib.Path('/proc') / str(pid) / 'exe'
    running_path = os.readlink(executable)
    if running_path.endswith(' (deleted)'):
        running_path = running_path[:-10]
    if running_path != str(binary):
        raise RuntimeError('Service MainPID is not running the requested binary path')
    build = json.loads(execute([str(executable), '--version']))
    logs = execute(['journalctl', '--user', '-u', name, '_PID=' + str(pid),
                    '--since=-2 minutes', '--no-pager', '-o', 'cat'])
    metrics = None
    for line in logs.splitlines():
        try:
            value = json.loads(line)
            if value.get('event') == 'agent_metrics':
                metrics = value
        except (ValueError, AttributeError):
            pass
    idle = bool(metrics and 0 <= time.time() * 1000 - metrics['time'] < 90000 and
                metrics.get('pythonTasks', 0) == 0 and
                all(metrics.get(key, -1) == 0 for key in
                    ['runtimes', 'archiveReaders', 'approvals', 'queuedCommands', 'fileRequests',
                     'fileQueueBytes', 'bufferedEvents', 'storageIngressBytes', 'relayEgressBytes']))
    return {'pid': pid, 'build': build, 'idle': idle, 'metrics': metrics}


def target_status(binary, args):
    if not getattr(args, 'recover_stopped_evidence', None):
        return status(binary, args.service)
    if int(execute(['systemctl', '--user', 'show', args.service, '--property=MainPID', '--value'])):
        raise RuntimeError('Stopped recovery requires a service with no process')
    evidence = json.loads(pathlib.Path(args.recover_stopped_evidence).read_text())
    if evidence.get('binary') != str(binary) or evidence.get('before', {}).get('idle') is not True:
        raise RuntimeError('Recovery requires the original successful idle preflight')
    if not args.database:
        raise RuntimeError('Stopped recovery requires --database')
    with sqlite3.connect('file:' + args.database + '?mode=ro', uri=True) as db:
        if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
            raise RuntimeError('Recovery database integrity check failed')
        if any(json.loads(row[0]).get('state') not in ('closed', 'failed')
               for row in db.execute('SELECT value FROM sessions')):
            raise RuntimeError('Recovery database has potentially active sessions')
    return {'pid': 0, 'idle': True, 'stoppedRecovery': True,
            'build': json.loads(execute([str(binary), '--version']))}


def schema_version(database):
    if not database:
        return None
    with sqlite3.connect('file:' + database + '?mode=ro', uri=True) as db:
        return db.execute('PRAGMA user_version').fetchone()[0]


def identity(build, args):
    if (build.get('commit') != args.commit or build.get('sourceDigest') != args.source_digest
            or (build.get('dirty') is not False and not getattr(args, 'allow_uncommitted', False))
            or build.get('protocol') != 1
            or build.get('target') != 'linux-x86_64'):
        raise RuntimeError('Candidate build identity does not match the requested deployment source')


def first_status(binary, name):
    if binary.exists() or binary.is_symlink():
        raise RuntimeError('First install requires an unused binary path')
    if execute(['systemctl', '--user', 'show', name, '--property=LoadState', '--value']) != 'not-found':
        raise RuntimeError('First install requires an unused user service name')
    if not binary.parent.is_dir():
        raise RuntimeError('Create the binary directory before first install')
    return {'installed': False}


def first_install(args):
    binary = pathlib.Path(args.binary)
    candidate = pathlib.Path(args.candidate)
    if (candidate.parent != binary.parent or candidate == binary
            or candidate.is_symlink() or not candidate.is_file()):
        raise RuntimeError('First install requires a regular staged file next to the destination')
    try:
        first_status(binary, args.service)
        if hashlib.sha256(candidate.read_bytes()).hexdigest() != args.sha256:
            raise RuntimeError('Uploaded binary SHA256 mismatch')
        candidate.chmod(0o700)
        build = json.loads(execute([str(candidate), '--version']))
        identity(build, args)
        os.link(candidate, binary)
        return {'binary': str(binary), 'build': build, 'sha256': args.sha256}
    finally:
        candidate.unlink()


def legacy_sessions(database, approvals):
    """Older binaries close all sessions on SIGTERM without recording a restart."""
    with sqlite3.connect(pathlib.Path(database).as_uri() + '?mode=ro', uri=True) as db:
        rows = db.execute("SELECT id,value FROM sessions WHERE json_extract(value,'$.state')='ready'")
        snapshot = []
        for session, raw in rows:
            item = json.loads(raw)
            if (item.get('mode') != 'web' or not item.get('threadId') or item.get('deleted')
                    or item.get('archived')):
                continue
            interrupted = bool(item.get('running') and not item.get('external')
                               and not item.get('promptQueue') and approvals == 0)
            snapshot.append((session, item['threadId'], item['projectId'], interrupted))
        return snapshot


def handoff_sessions(database, snapshot):
    if not snapshot:
        return 0
    with sqlite3.connect(pathlib.Path(database).as_uri() + '?mode=rw', uri=True) as db:
        db.execute('CREATE TABLE IF NOT EXISTS session_restarts('
                   'session TEXT PRIMARY KEY, interrupted INTEGER NOT NULL)')
        count = 0
        for session, thread, project, interrupted in snapshot:
            count += db.execute(
                "INSERT OR IGNORE INTO session_restarts SELECT id,? FROM sessions "
                "WHERE id=? AND json_extract(value,'$.threadId')=? "
                "AND json_extract(value,'$.projectId')=? AND NOT coalesce(json_extract(value,'$.deleted'),0)",
                (int(interrupted), session, thread, project)).rowcount
        return count


def raise_history_limits(path, stamp):
    """Update only the four limits with the service stopped. Keep a private rollback copy."""
    with open(str(path) + '.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        original = path.read_bytes()
        config = json.loads(original)
        history = config.setdefault('historyStorage', {})
        limits = {'maxBytes': 2**31, 'maxSessionBytes': 2**29,
                  'maxRecords': 1000000, 'maxSessionRecords': 256000}
        for key, floor in limits.items():
            history[key] = max(history.get(key, 0), floor)
        backup = path.with_name(path.name + '.backup-' + stamp)
        with os.fdopen(os.open(backup, os.O_EXCL | os.O_CREAT | os.O_WRONLY, 0o600), 'wb') as out:
            out.write(original)
        candidate = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
                candidate = pathlib.Path(out.name)
                out.write((json.dumps(config, indent=2) + '\n').encode())
            candidate.replace(path)
        finally:
            if candidate:
                candidate.unlink(missing_ok=True)
        return backup


def install(args):
    binary = pathlib.Path(args.binary)
    candidate = pathlib.Path(args.candidate)
    if binary.is_symlink() or candidate.is_symlink() or not binary.is_file() or not candidate.is_file():
        raise RuntimeError('Existing binary and candidate must be regular files, not symlinks')
    if candidate.parent != binary.parent:
        raise RuntimeError('Candidate must be on the same directory/filesystem as the existing binary')
    if hashlib.sha256(candidate.read_bytes()).hexdigest() != args.sha256:
        raise RuntimeError('Uploaded binary SHA256 mismatch')
    candidate.chmod(0o700)
    identity(json.loads(execute([str(candidate), '--version'])), args)
    descriptor = os.open(str(binary) + '.deploy.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'w'):
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        before = target_status(binary, args)
        if not before['idle'] and not args.allow_restart_active:
            raise RuntimeError('Agent became busy; candidate staged but service was not stopped')
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
        backup = pathlib.Path(str(binary) + '.backup-' + stamp)
        # Preserve the executable actually running, even if an auto-update replaced its disk path.
        shutil.copy2('/proc/' + str(before['pid']) + '/exe' if before['pid'] else binary, backup)
        backup.chmod(0o700)
        database = getattr(args, 'database', None)
        config_path = config_backup = None
        adjust = getattr(args, 'long_task_history', False)
        if (not database or adjust) and before['pid']:
            command = pathlib.Path('/proc/' + str(before['pid']) + '/cmdline').read_bytes().decode().split('\0')
            if '--config' in command:
                config_path = pathlib.Path(command[command.index('--config') + 1]).resolve(strict=True)
                config = json.loads(config_path.read_text())
                database = str(pathlib.Path(config['dataDir']) / 'agent.db')
        if adjust and (not config_path or not before['idle']):
            raise RuntimeError('History changes require an idle service with an explicit config')
        old_schema = schema_version(database)
        snapshot = []
        if (args.allow_restart_active and database and old_schema == 2 and
                before['build'].get('version') in ('0.6.37', '0.6.38')):
            snapshot = legacy_sessions(database, (before.get('metrics') or {}).get('approvals'))
        stopped = False
        try:
            stopped = True
            service('stop', args.service)
            if adjust:
                config_backup = raise_history_limits(config_path, stamp)
            candidate.replace(binary)
            handed_off = handoff_sessions(database, snapshot)
            service('start', args.service)
            pid = int(execute(['systemctl', '--user', 'show', args.service, '--property=MainPID', '--value']))
            if not pid:
                raise RuntimeError('New Agent service has no MainPID')
            identity(json.loads(execute(['/proc/' + str(pid) + '/exe', '--version'])), args)
            until = time.monotonic() + args.verify_seconds
            connected = False
            while time.monotonic() < until:
                if service('is-active', args.service) != 'active':
                    raise RuntimeError('New Agent service stopped during verification')
                current = execute(['systemctl', '--user', 'show', args.service, '--property=MainPID', '--value'])
                if current != str(pid):
                    raise RuntimeError('Agent unexpectedly restarted during verification')
                logs = execute(['journalctl', '--user', '-u', args.service, '_PID=' + str(pid),
                                '--no-pager', '-o', 'cat'])
                connected = connected or 'Agent connected:' in logs
                if 'Pong timeout' in logs or 'Reconnect budget exhausted' in logs:
                    raise RuntimeError('New Agent lost the relay connection during verification')
                time.sleep(min(5, max(0, until - time.monotonic())))
            if not connected:
                raise RuntimeError('New Agent did not complete the relay handshake')
            after = status(binary, args.service)
            identity(after['build'], args)
            return {'before': before, 'after': after, 'backup': str(backup),
                    'verifiedSeconds': args.verify_seconds, 'connected': connected,
                    'configBackup': str(config_backup) if config_backup else None,
                    'legacySessionsHandedOff': handed_off}
        except Exception as error:
            if stopped:
                try:
                    service('stop', args.service)
                    if config_backup:
                        config_backup.replace(config_path)
                    if getattr(args, 'recover_stopped_evidence', None) or schema_version(database) != old_schema:
                        raise RuntimeError('Database migration/recovery forbids binary-only rollback; new binary retained with service stopped')
                    if snapshot:
                        with sqlite3.connect(pathlib.Path(database).as_uri() + '?mode=rw', uri=True) as db:
                            if db.execute("SELECT 1 FROM sqlite_master WHERE name='session_restarts'").fetchone():
                                db.executemany('DELETE FROM session_restarts WHERE session=?',
                                               [(row[0],) for row in snapshot])
                    rollback = pathlib.Path(str(binary) + '.rollback-' + stamp)
                    shutil.copy2(backup, rollback)
                    rollback.replace(binary)
                    service('start', args.service)
                except Exception as rollback_error:
                    raise RuntimeError('Install failed: ' + str(error) + '; rollback failed: ' +
                                       str(rollback_error) + '; backup: ' + str(backup)) from error
            raise RuntimeError('Install failed: ' + str(error) + '; restored backup: ' + str(backup)) from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['status', 'install', 'first-status', 'first-install'])
    for name in ['binary', 'service', 'commit', 'candidate', 'sha256', 'source-digest']:
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--verify-seconds', type=int, required=True)
    parser.add_argument('--allow-restart-active', action='store_true')
    parser.add_argument('--allow-uncommitted', action='store_true')
    parser.add_argument('--recover-stopped-evidence')
    parser.add_argument('--long-task-history', action='store_true')
    parser.add_argument('--database')
    args = parser.parse_args()
    if args.operation == 'status':
        result = target_status(pathlib.Path(args.binary), args)
    elif args.operation == 'first-status':
        result = first_status(pathlib.Path(args.binary), args.service)
    elif args.operation == 'first-install':
        result = first_install(args)
    else:
        result = install(args)
    print(json.dumps(result), flush=True)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'error': str(error)}), flush=True)
        raise SystemExit(1)
