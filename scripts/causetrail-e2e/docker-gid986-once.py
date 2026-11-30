"""Fixed, externally approved zrj/docker membership operation; never calls Docker."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

COMMAND = ['/usr/sbin/usermod', '-a', '-G', 'docker', 'zrj']
COMMAND_SHA = '3a13bd1770d39a916adeae681618e232db473c253fc0601c60505b073ef29f01'
ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'HOME': '/tmp'}


def require(ok, code):
    if not ok:
        raise ValueError(code)


def state():
    import grp
    import pwd
    user, group = pwd.getpwnam('zrj'), grp.getgrnam('docker')
    require(pwd.getpwuid(1000).pw_name == 'zrj' and grp.getgrgid(986).gr_name == 'docker',
            'STOP_ACCOUNT_OR_GROUP_ALIAS')
    path = '/var/run/docker.sock'
    sock = os.lstat(path)
    tool = Path(COMMAND[0])
    with os.fdopen(os.open(str(tool), os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size < 1048576, 'STOP_USERMOD_FILE_TYPE')
        digest = hashlib.sha256(stream.read()).hexdigest()
    return dict(actor=dict(uid=os.getuid(), euid=os.geteuid(), gid=os.getgid(),
                           name=pwd.getpwuid(os.getuid()).pw_name, pid=os.getpid(), groups=os.getgroups()),
                account=dict(name=user.pw_name, uid=user.pw_uid, gid=user.pw_gid),
                dockerGroup=dict(name=group.gr_name, gid=group.gr_gid, members=sorted(group.gr_mem)),
                persistentGroups=sorted(os.getgrouplist('zrj', user.pw_gid)),
                socket=dict(path=path, realpath=os.path.realpath(path), uid=sock.st_uid, gid=sock.st_gid,
                            mode=stat.S_IMODE(sock.st_mode), socket=stat.S_ISSOCK(sock.st_mode),
                            symlink=stat.S_ISLNK(sock.st_mode), readable=os.access(path, os.R_OK),
                            writable=os.access(path, os.W_OK)),
                usermod=dict(path=str(tool), realpath=str(tool.resolve()), uid=info.st_uid, gid=info.st_gid,
                             mode=stat.S_IMODE(info.st_mode), nlink=info.st_nlink, sha256=digest))


def validate(s, mode):
    actor = s['actor']
    expected = (0, 0, 0, 'root') if mode == 'APPLY' else (1000, 1000, 1000, 'zrj')
    require(tuple(actor[key] for key in ('uid', 'euid', 'gid', 'name')) == expected, 'STOP_OPERATOR_IDENTITY')
    require(s['account'] == dict(name='zrj', uid=1000, gid=1000)
            and (s['dockerGroup']['name'], s['dockerGroup']['gid']) == ('docker', 986), 'STOP_ACCOUNT_OR_GROUP')
    sock = s['socket']
    require(sock['path'] == '/var/run/docker.sock' and sock['socket'] and not sock['symlink']
            and (sock['uid'], sock['gid'], sock['mode']) == (0, 986, 0o660), 'STOP_SOCKET_STATE')
    require(s['usermod'] == dict(path=COMMAND[0], realpath=COMMAND[0], uid=0, gid=0,
                                mode=0o755, nlink=1, sha256=COMMAND_SHA), 'STOP_USERMOD_PIN')


def operate(mode, nonce, *, reader=state, runner=subprocess.Popen):
    report = dict(protocol='causetrail-zrj-gid986-once-v1', nonce=nonce, mode=mode, status='STOP',
                  before=None, after=None, invocationCount=0, command=None, firstError=None,
                  physicalTransport='REAL_LINUX' if reader is state and runner is subprocess.Popen else 'INJECTED_OFFLINE',
                  authority='EXTERNAL_APPROVAL_REQUIRED_NOT_ESTABLISHED_BY_THIS_PROGRAM')
    try:
        require(mode in ('APPLY', 'READBACK') and re.fullmatch('[a-f0-9]{32}', nonce), 'STOP_ARGUMENTS')
        before = reader()
        report['before'] = before
        validate(before, mode)
        if mode == 'READBACK':
            require(986 in before['persistentGroups'] and 986 in before['actor']['groups']
                    and before['socket']['readable'] and before['socket']['writable'], 'STOP_FRESH_GROUP_READBACK')
            report['status'] = 'PASS_FRESH_ZRJ_GROUP_READBACK_NOT_INVENTORY'
        elif 986 in before['persistentGroups']:
            report['status'] = 'NO_CHANGE_PERSISTENT_GID986_PRESENT'
        else:
            report['invocationCount'] = 1
            report['command'] = dict(argv=list(COMMAND), exitCode=None, timedOut=False,
                                     stdoutBase64='', stderrBase64='', captureComplete=False)
            child = runner(COMMAND, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           env=dict(ENV), shell=False, start_new_session=True, close_fds=True)
            try:
                stdout, stderr = child.communicate(timeout=15)
            except subprocess.TimeoutExpired as failure:
                report['command']['timedOut'] = True
                child.kill()
                try:
                    stdout, stderr = child.communicate(timeout=2)
                except subprocess.TimeoutExpired:
                    stdout, stderr = failure.output or b'', failure.stderr or b''
            report['command'].update(exitCode=child.returncode, captureComplete=child.returncode is not None,
                                     stdoutBase64=base64.b64encode(stdout).decode('ascii'),
                                     stderrBase64=base64.b64encode(stderr).decode('ascii'))
            require(not report['command']['timedOut'] and child.returncode == 0 and not stderr,
                    'STOP_USERMOD_RESULT_PRESERVE_NO_RETRY')
            after = reader()
            report['after'] = after
            validate(after, mode)
            require(set(after['persistentGroups']) == set(before['persistentGroups']) | {986}
                    and set(after['dockerGroup']['members']) == set(before['dockerGroup']['members']) | {'zrj'}
                    and after['socket'] == before['socket'] and after['usermod'] == before['usermod'],
                    'STOP_POST_STATE_UNKNOWN_NO_RETRY')
            report['status'] = 'MEMBERSHIP_CHANGED_INDEPENDENT_READBACK_REQUIRED'
    except Exception as failure:
        message = str(failure)
        report['firstError'] = message if re.fullmatch('[A-Z0-9_]+', message) else 'STOP_OS_ERROR_PRESERVE_NO_RETRY'
        report['exceptionType'] = type(failure).__name__
        report['errno'] = getattr(failure, 'errno', None)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('APPLY', 'READBACK'), required=True)
    parser.add_argument('--nonce', required=True)
    parser.add_argument('--expected-self-sha256', required=True)
    args = parser.parse_args()
    require(sys.platform == 'linux' and dict(os.environ) == ENV, 'STOP_LINUX_ENVIRONMENT')
    # The approved external loader has already hashed these bytes before compilation.
    # Do not reopen a mutable source path or use a self-check as the trust root.
    approved = globals().get('__approved_source_bytes__')
    require(isinstance(approved, bytes)
            and hashlib.sha256(approved).hexdigest() == args.expected_self_sha256, 'STOP_APPROVED_SOURCE_CONTEXT')
    report = operate(args.mode, args.nonce)
    report['sourceLoadMethod'] = 'APPROVED_BYTES_VERIFIED_BEFORE_COMPILE'
    report['approvedSourceSha256'] = args.expected_self_sha256
    print(json.dumps(report, separators=(',', ':')))
    return 0 if report['status'] != 'STOP' else 1


if __name__ == '__main__':
    sys.exit(main())
