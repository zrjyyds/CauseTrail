"""Fixed read-only inventory launcher; detach its child from the WSL terminal.

Reuse the existing inventory probe unchanged. No Docker executor or group writer.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys

PROBE = Path('/mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/pre-node-no-tty-sudo-preflight.py')
PROBE_SHA = 'a9fc66929218abc070f9875c2bc80cefc28a86956022fdb4e691e3d0465ce931'
SID = 'S-1-5-21-4275230604-61085315-700931950-1001'
ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'HOME': '/tmp'}
LIMIT = 1048576


def read_state():
    import grp
    import pwd
    user, group = pwd.getpwnam('zrj'), grp.getgrnam('docker')
    path = '/var/run/docker.sock'
    info = os.lstat(path)
    return dict(uid=os.getuid(), gid=os.getgid(), user=pwd.getpwuid(os.getuid()).pw_name,
                pid=os.getpid(), groups=os.getgroups(), persistentGroups=os.getgrouplist('zrj', user.pw_gid),
                accountUid=user.pw_uid, accountGid=user.pw_gid, dockerGid=group.gr_gid,
                socket=dict(path=path, realpath=os.path.realpath(path), uid=info.st_uid, gid=info.st_gid,
                            mode=stat.S_IMODE(info.st_mode), socket=stat.S_ISSOCK(info.st_mode),
                            symlink=stat.S_ISLNK(info.st_mode), readable=os.access(path, os.R_OK),
                            writable=os.access(path, os.W_OK)),
                stdioTTY=[os.isatty(fd) for fd in (0, 1, 2)], stdinPipe=stat.S_ISFIFO(os.fstat(0).st_mode))


def run_session(nonce, *, state_reader=None, process_factory=None, kill_group=None):
    injected = any(value is not None for value in (state_reader, process_factory, kill_group))
    report = dict(protocol='causetrail-fixed-inventory-session-v1', scope='TEST_ONLY_READONLY_INVENTORY',
                  nonce=nonce, physicalTransport='INJECTED_TEST_ONLY' if injected else 'WSL_REAL_PYTHON_SESSION',
                  status='STOP', firstUnderlyingError=None, state=None, child=None,
                  formalAcceptance='NOT_VERIFIED', liveEnabled=False)
    child, stdout, stderr = None, b'', b''
    timed_out, reaped = False, False
    argv = [sys.executable, '-I', '-B', str(PROBE), '--expected-sha256', PROBE_SHA,
            '--windows-sid', SID, '--docker-access', 'USER_SOCKET_INVENTORY']
    try:
        if not re.fullmatch(r'[a-f0-9]{32}', nonce):
            raise ValueError('INVENTORY_SESSION_NONCE_REJECTED')
        if not injected and (sys.platform != 'linux' or dict(os.environ) != ENV):
            raise ValueError('FIXED_LINUX_ENVIRONMENT_REQUIRED')
        state = (state_reader or read_state)()
        report['state'] = state
        if (state['uid'], state['gid'], state['user'], state['accountUid'], state['accountGid'], state['dockerGid']) != (1000, 1000, 'zrj', 1000, 1000, 986):
            raise ValueError('INVENTORY_SESSION_IDENTITY_REJECTED')
        if 986 not in state['groups'] or 986 not in state['persistentGroups']:
            raise ValueError('LINUX_DOCKER_GROUP_REQUIRED')
        socket = state['socket']
        if (not socket['socket'] or socket['symlink'] or socket['uid'] != 0 or socket['gid'] != 986
                or socket['mode'] != 0o660 or not socket['readable'] or not socket['writable']):
            raise ValueError('INVENTORY_SOCKET_STATE_REJECTED')
        if any(state['stdioTTY']) or not state['stdinPipe']:
            raise ValueError('INVENTORY_PARENT_PIPE_REQUIRED')
        if not injected:
            info = PROBE.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or PROBE.resolve() != PROBE or hashlib.sha256(PROBE.read_bytes()).hexdigest() != PROBE_SHA:
                raise ValueError('INVENTORY_PROBE_PIN_REJECTED')
        child = (process_factory or subprocess.Popen)(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, env=dict(ENV), shell=False, start_new_session=True, close_fds=True)
        try:
            stdout, stderr = child.communicate(input=b'', timeout=36)
            reaped = child.returncode is not None
        except subprocess.TimeoutExpired as failure:
            timed_out = True
            stdout, stderr = failure.output or b'', failure.stderr or b''
            (kill_group or os.killpg)(child.pid, signal.SIGKILL)
            try:
                stdout, stderr = child.communicate(timeout=2)
                reaped = child.returncode is not None
            except subprocess.TimeoutExpired as partial:
                stdout, stderr = partial.output or stdout, partial.stderr or stderr
            raise ValueError('INVENTORY_CHILD_TIMEOUT_NO_RETRY')
        if len(stdout) > LIMIT or len(stderr) > LIMIT:
            raise ValueError('INVENTORY_CHILD_OUTPUT_LIMIT')
        value = json.loads(stdout.decode('utf-8'))
        if value.get('firstUnderlyingError'):
            raise ValueError(value['firstUnderlyingError'])
        identity = value.get('identity') or {}
        if (child.returncode != 0 or stderr or not reaped
                or value.get('protocol') != 'causetrail-user-socket-inventory-v1'
                or value.get('status') != 'PASS_READONLY_USER_SOCKET_INVENTORY'
                or identity.get('pid') != child.pid or identity.get('ppid') != state['pid']
                or identity.get('sessionId') != child.pid or identity.get('processGroupId') != child.pid
                or identity.get('controllingTTY') is not False
                or any(identity.get(key) is not False for key in ('stdinIsTTY', 'stdoutIsTTY', 'stderrIsTTY'))
                or identity.get('stdinFdType') != 'PIPE'):
            raise ValueError('INVENTORY_CHILD_SESSION_OR_RESULT_REJECTED')
        report['status'] = 'PASS_SESSION_INVENTORY_NOT_FORMAL_AUTHORITY'
    except Exception as failure:
        message = str(failure)
        report['firstUnderlyingError'] = message if re.fullmatch(r'[A-Z0-9_]+', message) else 'INVENTORY_SESSION_OS_OR_PARSE_ERROR'
        report['exceptionType'] = type(failure).__name__
        report['errno'] = getattr(failure, 'errno', None)
    finally:
        if child is not None:
            report['child'] = dict(argv=argv, pid=child.pid, exitCode=child.returncode, timedOut=timed_out,
                                  reaped=reaped, cleanupConfirmed=reaped,
                                  stdoutBase64=base64.b64encode(stdout).decode('ascii'), stderrBase64=base64.b64encode(stderr).decode('ascii'),
                                  stdoutBytes=len(stdout), stderrBytes=len(stderr),
                                  stdoutSha256=hashlib.sha256(stdout).hexdigest(), stderrSha256=hashlib.sha256(stderr).hexdigest())
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--expected-self-sha256', required=True)
    parser.add_argument('--nonce', required=True)
    args = parser.parse_args()
    source = Path(__file__).absolute()
    info = source.lstat()
    if source.resolve() != source or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or hashlib.sha256(source.read_bytes()).hexdigest() != args.expected_self_sha256:
        raise ValueError('INVENTORY_SESSION_SOURCE_REJECTED')
    result = run_session(args.nonce)
    print(json.dumps(result, separators=(',', ':')))
    return 0 if result['status'] == 'PASS_SESSION_INVENTORY_NOT_FORMAL_AUTHORITY' else 1


if __name__ == '__main__':
    sys.exit(main())
