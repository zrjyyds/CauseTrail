#!/usr/bin/python3
"""Run-scoped, ordinary-user Linux ptrace and independent Docker observation.

No model/provider code, environment inheritance, system trace or attach operation.
The existing Worker protocol is relayed unchanged; only its receipt is augmented.
"""
import base64
import ctypes
import errno
import hashlib
import http.client
import json
import os
import re
import select
import signal
import socket
import struct
import sys
import threading
import time
from pathlib import Path


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def need(value, code):
    if not value:
        raise RuntimeError(code)


def save(path, value):
    with open(path, 'x', encoding='utf8') as output:
        json.dump(value, output, ensure_ascii=False, indent=2)
        output.write('\n')
        output.flush()
        os.fsync(output.fileno())


class Journal:
    def __init__(self, path):
        self.file = open(path, 'x', encoding='utf8')
        self.chain = '0' * 64
        self.seq = 0
        self.lock = threading.Lock()

    def event(self, value):
        with self.lock:
            self.seq += 1
            payload = canonical(value).decode()
            digest = sha(f'{self.chain}|{self.seq}|{payload}'.encode())
            self.file.write(json.dumps(dict(sequence=self.seq, previousSha256=self.chain,
                                           payloadJson=payload, sha256=digest)) + '\n')
            self.file.flush()
            os.fsync(self.file.fileno())
            self.chain = digest


class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, timeout=5):
        super().__init__('localhost', timeout=timeout)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/var/run/docker.sock')


def docker(method, route):
    connection = UnixHTTP()
    connection.request(method, route)
    response = connection.getresponse()
    body = response.read(4 * 1024 * 1024)
    status = response.status
    connection.close()
    need(status in (200, 201, 204, 404), 'DOCKER_HTTP_REJECTED_' + str(status))
    return status, json.loads(body) if body else None


def identity(pid):
    stat = Path(f'/proc/{pid}/stat').read_text()
    rest = stat[stat.rfind(')') + 2:].split()
    status = Path(f'/proc/{pid}/status').read_text()
    fields = dict(line.split(':', 1) for line in status.splitlines() if ':' in line)
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    return dict(pid=pid, ppid=int(rest[1]), startTicks=rest[19],
                uid=int(fields['Uid'].split()[0]), tgid=int(fields['Tgid']),
                identityKey=f'{boot}:{pid}:{rest[19]}')


def worker_argv(deployment):
    return [deployment['nodePath'], deployment['workerPath'], deployment['nodeSha256'],
            deployment['workerSha256'], sha(canonical(deployment)), deployment.get('dockerAccess', 'USER_SOCKET'),
            '--deployment-contract', base64.urlsafe_b64encode(json.dumps(deployment, separators=(',', ':')).encode()).decode().rstrip('=')]


def checked_config(filename):
    config = json.loads(Path(filename).read_text())
    need(config['schema'] == 'causetrail.cross-domain-observer.v1', 'CONFIG_SCHEMA_REJECTED')
    need(os.getuid() == config['uid'] != 0, 'ORDINARY_LINUX_USER_REQUIRED')
    script = str(Path(__file__).resolve())
    need(sha(Path(script).read_bytes()) == config['scriptSha256'], 'OBSERVER_SOURCE_HASH_MISMATCH')
    need(re.fullmatch(r'[A-Za-z0-9_-]{1,100}', config['taskId']) and
         re.fullmatch(r'[A-Za-z0-9_-]{1,100}', config['runId']), 'RUN_ID_REJECTED')
    need(config['socketPath'] == '/tmp/ctob-' + sha((config['taskId'] + '|' + config['runId']).encode())[:32] + '.sock',
         'SESSION_SOCKET_IDENTITY_REJECTED')
    need(1000 <= config.get('leaseMs', 5000) <= 10000, 'LEASE_REJECTED')
    need(1000 <= config.get('timeoutMs', 3600000) <= 3600000, 'SUPERVISION_TIMEOUT_REJECTED')
    dep = config['deployment']
    for file, pin in [(dep['nodePath'], dep['nodeSha256']), (dep['workerPath'], dep['workerSha256']),
                      ('/usr/bin/docker', dep['accessContract']['dockerCliSha256'])]:
        need(Path(file).is_file() and not Path(file).is_symlink() and sha(Path(file).read_bytes()) == pin,
             'RUNTIME_SOURCE_HASH_MISMATCH')
    return config


def verify_ptrace():
    child = os.fork()
    if child == 0:
        ptrace(0, 0)
        os.kill(os.getpid(), signal.SIGSTOP)
        os._exit(0)
    try:
        _, status = os.waitpid(child, 0)
        need(os.WIFSTOPPED(status), 'PTRACE_READY_STOP_REQUIRED')
        ptrace(0x4200, child, 0, 0x10005e)
        ptrace(7, child)
        while True:
            _, status = os.waitpid(child, 0)
            if os.WIFEXITED(status):
                need(os.WEXITSTATUS(status) == 0, 'PTRACE_READY_EXIT_REJECTED')
                return
            need(os.WIFSTOPPED(status), 'PTRACE_READY_WAIT_REJECTED')
            ptrace(7, child)
    finally:
        try:
            os.kill(child, signal.SIGKILL)
        except ProcessLookupError:
            pass


class Session:
    def __init__(self, config):
        self.config = config
        self.directory = Path(config['directory'])
        self.directory.mkdir(parents=False, exist_ok=False)
        self.journal = Journal(self.directory / 'docker-events.jsonl')
        self.names = {}
        self.requests = {}
        self.failure = None
        self.stopping = False
        self.last_ping = time.monotonic()
        self.started = self.last_ping
        self.lock = threading.RLock()
        self.event_ready = threading.Event()
        self.handlers = []
        self.baseline_ids = set()

    def fail(self, error):
        with self.lock:
            if self.failure is None:
                self.failure = str(error) if isinstance(error, RuntimeError) else type(error).__name__
                self.journal.event(dict(kind='FIRST_ERROR', code=self.failure,
                                        errno=getattr(error, 'errno', None)))
                print(json.dumps(dict(kind='FAILED', error=self.failure)), flush=True)
            self.stopping = True

    def events(self):
        try:
            connection = UnixHTTP(timeout=None)
            connection.request('GET', '/events?filters=%7B%22type%22%3A%5B%22container%22%5D%7D')
            response = connection.getresponse()
            need(response.status == 200, 'DOCKER_EVENT_SUBSCRIPTION_REJECTED')
            self.event_ready.set()
            while not self.stopping:
                line = response.readline(131072)
                need(line, 'DOCKER_EVENT_STREAM_LOST')
                event = json.loads(line)
                attrs = event.get('Actor', {}).get('Attributes', {})
                name = attrs.get('name', '')
                with self.lock:
                    if name not in self.names:
                        if event.get('Actor', {}).get('ID') in self.baseline_ids:
                            self.journal.event(dict(kind='EXTERNAL_CONTAINER_EVENT', containerId=event['Actor']['ID'], action=event.get('Action')))
                            self.fail(RuntimeError('EXTERNAL_CONTAINER_CHANGED_STOP'))
                        continue
                    record = self.names[name]
                    observed = dict(kind='DOCKER_EVENT', action=event.get('Action'),
                                    containerId=event.get('Actor', {}).get('ID'), name=name,
                                    timeNano=str(event.get('timeNano')), exitCode=attrs.get('exitCode'))
                    record['events'].append(observed)
                    self.journal.event(observed)
        except Exception as error:
            if not self.stopping:
                self.fail(error)

    def rpc(self, message):
        with self.lock:
            need(not self.stopping, 'SESSION_STOPPED')
            kind = message['kind']
            if kind == 'HELLO':
                frame = message['frame']
                request = frame['request']
                digest = frame['requestDigest']
                need(frame['kind'] == 'INPUT' and digest == sha(canonical(request)) and
                     request['taskId'] == self.config['taskId'] and request['runId'] == self.config['runId'] and
                     request['imageId'] == self.config['deployment']['accessContract']['imageId'] and
                     request['deploymentDigest'] == sha(canonical(self.config['deployment'])), 'INPUT_IDENTITY_REJECTED')
                need(message['argv'] == worker_argv(self.config['deployment']), 'WORKER_ARGV_REJECTED')
                need(digest not in self.requests, 'OBSERVED_REQUEST_REPLAY_REJECTED')
                self.requests[digest] = dict(input=request, complete=False, names=[])
                return dict(ok=True, directory=str(self.directory), uid=self.config['uid'])
            digest = message['requestDigest']
            request = self.requests[digest]
            if kind == 'FAIL':
                need(re.fullmatch(r'[A-Z][A-Z0-9_]{0,100}', message['code']), 'TRACE_FAILURE_CODE_REJECTED')
                self.fail(RuntimeError(message['code']))
                return dict(ok=True)
            if kind == 'NAME':
                args = message['args']
                need(args[:3] == ['--host', 'unix:///var/run/docker.sock', 'create'], 'CREATE_ENDPOINT_REJECTED')
                name = args[args.index('--name') + 1]
                need(re.fullmatch(r'causetrail-[a-f0-9]{32}', name) and name not in self.names,
                     'CONTAINER_NAME_REJECTED')
                self.names[name] = dict(name=name, requestDigest=digest, args=args, events=[], ready=None)
                request['names'].append(name)
                # Durable before the traced docker CLI is allowed to execute create.
                self.journal.event(dict(kind='CONTAINER_RESERVED', name=name, requestDigest=digest,
                                        imageId=request['input']['imageId']))
                return dict(ok=True)
            if kind == 'READY':
                ready = message['ready']
                need(len(request['names']) == 1, 'ONE_CONTAINER_REQUIRED')
                record = self.names[request['names'][0]]
                status, observed = docker('GET', '/containers/' + record['name'] + '/json')
                need(status == 200, 'INDEPENDENT_CONTAINER_MISSING')
                inp = request['input']
                need(ready['requestDigest'] == digest and ready['taskId'] == inp['taskId'] and ready['runId'] == inp['runId'] and
                     ready['imageId'] == inp['imageId'] and ready['deploymentDigest'] == inp['deploymentDigest'] and
                     observed['Id'] == ready['containerId'] and observed['Image'] == inp['imageId'] and
                     observed['State']['Status'] == 'created', 'INDEPENDENT_READY_IDENTITY_REJECTED')
                host = observed['HostConfig']
                need(host['NetworkMode'] == 'none' and host['ReadonlyRootfs'] and not host['Privileged'] and
                     host['CapDrop'] == ['ALL'] and observed['Config']['User'] == '10001:10001' and
                     'no-new-privileges' in str(host['SecurityOpt']) and host['PidMode'] == '' and
                     host['IpcMode'] == 'none', 'INDEPENDENT_ISOLATION_REJECTED')
                mounts = observed['Mounts']
                need(len(mounts) == 5 and sorted(m['Destination'] for m in mounts) ==
                     ['/dev/shm', '/etc/hostname', '/etc/hosts', '/etc/resolv.conf', '/workspace'] and
                     all(m['Type'] == 'bind' and m['RW'] == (m['Destination'] == '/workspace') for m in mounts),
                     'INDEPENDENT_MOUNTS_REJECTED')
                workspace = next(m['Source'] for m in mounts if m['Destination'] == '/workspace')
                need(workspace == ready['workspacePath'] and workspace.startswith('/tmp/causetrail-bridge-') and
                     str(Path(workspace).resolve()) == workspace, 'INDEPENDENT_WORKSPACE_REJECTED')
                files = list(inp['files'])
                if inp.get('executionBinding', {}).get('role') == 'VALIDATOR_COMPILE':
                    assets = self.config['deployment']['validatorAssets']
                    for pin in assets['files']:
                        source = Path(assets['root']) / pin['path']
                        need(source.is_file() and not source.is_symlink() and sha(source.read_bytes()) == pin['sha256'],
                             'TRUSTED_TEST_SOURCE_REJECTED')
                        files.append(dict(path='causetrail-trusted-validator/' + pin['path'], sha256=pin['sha256']))
                pins = []
                for file in files:
                    filename = Path(workspace) / file['path']
                    need(not Path(file['path']).is_absolute() and '..' not in Path(file['path']).parts and
                         str(filename.resolve()).startswith(workspace + '/') and filename.is_file() and
                         not filename.is_symlink() and sha(filename.read_bytes()) == file['sha256'],
                         'INDEPENDENT_SNAPSHOT_REJECTED')
                    pins.append(dict(path=file['path'], sha256=file['sha256']))
                # State timestamps can change between independent reads; compare immutable launch content.
                created = dict(observed)
                proof = dict(kind='INDEPENDENT_READY', requestDigest=digest, containerId=observed['Id'],
                             imageId=observed['Image'], mounts=mounts, snapshotPins=pins,
                             executionBinding=inp.get('executionBinding'),
                             configSha256=sha(canonical(observed['Config'])), hostConfigSha256=sha(canonical(host)),
                             createdReadbackSha256=sha(canonical(created)))
                record['ready'] = proof
                self.journal.event(proof)
                return dict(ok=True, proof=sha(canonical(proof)))
            if kind == 'BEFORE_REMOVE':
                name = message['name']
                need(name in request['names'], 'REMOVE_IDENTITY_REJECTED')
                status, observed = docker('GET', '/containers/' + name + '/json')
                need(status == 200 and observed['Image'] == request['input']['imageId'], 'REMOVE_READBACK_REJECTED')
                self.journal.event(dict(kind='INDEPENDENT_PRE_REMOVE', name=name, containerId=observed['Id'],
                                        state=observed['State']))
                return dict(ok=True)
            if kind == 'FINISH':
                result = message['result']
                trace = message['trace']
                need(trace['complete'] and trace['created'] == trace['exited'] and trace['rootExitCode'] == 0,
                     'LINUX_PROCESS_EXIT_NOT_VERIFIED')
                need(len(request['names']) == 1, 'CONTAINER_EVIDENCE_MISSING')
                record = self.names[request['names'][0]]
                need(record['ready'] and result.get('containerId') == record['ready']['containerId'], 'RESULT_CONTAINER_MISMATCH')
                # Wait for the same live event subscription, without reconnecting or replaying work.
                deadline = time.monotonic() + 2
                while not any(e['action'] == 'destroy' for e in record['events']) and time.monotonic() < deadline:
                    self.lock.release()
                    time.sleep(0.01)
                    self.lock.acquire()
                events = record['events']
                dies = [e for e in events if e['action'] == 'die']
                need(any(e['action'] == 'create' for e in events) and any(e['action'] == 'start' for e in events) and
                     len(dies) == 1 and int(dies[0]['exitCode']) == result['exitCode'] and
                     any(e['action'] == 'destroy' for e in events), 'DOCKER_LIFECYCLE_OR_EXIT_NOT_VERIFIED')
                need(docker('GET', '/containers/' + record['name'] + '/json')[0] == 404, 'CONTAINER_CLEANUP_NOT_VERIFIED')
                need(result['cleanupStatus'] == 'success' and result['windowsLinuxBridge']['workspaceCleanup'] == 'REMOVED',
                     'WORKSPACE_CLEANUP_NOT_VERIFIED')
                need(not Path(result['windowsLinuxBridge']['privateWorkspace']).exists(), 'WORKSPACE_STILL_EXISTS')
                request['complete'] = True
                proof = dict(status='PASS_TEST_ONLY', complete=True, requestDigest=digest,
                             taskId=self.config['taskId'], runId=self.config['runId'],
                             deploymentDigest=sha(canonical(self.config['deployment'])),
                             linuxTrace=trace, containerId=record['ready']['containerId'],
                             containerExitCode=result['exitCode'], readyProofSha256=sha(canonical(record['ready'])),
                             dockerEventsSha256=sha(canonical(events)), cleanupConfirmed=True)
                self.journal.event(dict(kind='REQUEST_COMPLETE', proof=proof))
                return dict(ok=True, proof=proof)
            need(kind == 'HEALTH', 'OBSERVER_MESSAGE_REJECTED')
            return dict(ok=True)

    def handle(self, connection):
        request_digest = None
        try:
            peer = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            need(peer[1] == self.config['uid'], 'PEER_UID_REJECTED')
            stream = connection.makefile('rwb', buffering=0)
            while not self.stopping:
                line = stream.readline(4 * 1024 * 1024)
                if not line:
                    break
                message = json.loads(line)
                if message['kind'] == 'HELLO':
                    request_digest = message['frame']['requestDigest']
                response = self.rpc(message)
                stream.write(canonical(response) + b'\n')
        except Exception as error:
            self.fail(error)
        finally:
            if request_digest in self.requests and not self.requests[request_digest]['complete'] and not self.stopping:
                self.fail(RuntimeError('TRACE_CHANNEL_LOST'))
            connection.close()

    def cleanup(self):
        complete = True
        for name, record in list(self.names.items()):
            try:
                status, current = docker('GET', '/containers/' + name + '/json')
                if status == 200:
                    need(current['Image'] == self.config['deployment']['accessContract']['imageId'], 'CLEANUP_IMAGE_MISMATCH')
                    if current['State']['Running']:
                        docker('POST', '/containers/' + name + '/kill')
                        _, waited = docker('POST', '/containers/' + name + '/wait?condition=not-running')
                        self.journal.event(dict(kind='CLEANUP_WAIT', name=name, exitCode=waited['StatusCode']))
                    docker('DELETE', '/containers/' + name + '?force=true&v=false')
                need(docker('GET', '/containers/' + name + '/json')[0] == 404, 'CLEANUP_CONTAINER_REMAINS')
            except Exception as error:
                complete = False
                self.journal.event(dict(kind='CLEANUP_ERROR', name=name, code=type(error).__name__))
        return complete

    def run(self):
        endpoint = self.config['socketPath']
        need(not Path(endpoint).exists(), 'NEW_SESSION_SOCKET_REQUIRED')
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(endpoint)
        os.chmod(endpoint, 0o600)
        server.listen(8)
        server.settimeout(0.1)
        version = docker('GET', '/version')[1]
        info = docker('GET', '/info')[1]
        access = self.config['deployment']['accessContract']
        need(info['ID'] == access['daemonId'] and version['Version'] == access['daemonVersion'], 'DAEMON_IDENTITY_REJECTED')
        inventory = lambda: sorted([dict(id=c['Id'], imageId=c['ImageID'], state=c['State'])
                                    for c in docker('GET', '/containers/json?all=true')[1]], key=lambda c: c['id'])
        baseline = inventory()
        self.baseline_ids = {container['id'] for container in baseline}
        save(self.directory / 'DOCKER_BASELINE.json', baseline)
        verify_ptrace()
        events = threading.Thread(target=self.events, daemon=True)
        events.start()
        need(self.event_ready.wait(5) and not self.failure, 'DOCKER_EVENTS_NOT_READY')
        print(json.dumps(dict(kind='READY', observerPid=os.getpid(), identity=identity(os.getpid()),
                              daemonId=info['ID'], imageId=access['imageId'], scriptSha256=self.config['scriptSha256'],
                              taskId=self.config['taskId'], runId=self.config['runId'], ptraceReady=True,
                              pythonVersion=sys.version.split()[0], pythonSha256=sha(Path(sys.executable).read_bytes()))), flush=True)
        pending = b''
        while not self.stopping:
            if select.select([sys.stdin.buffer], [], [], 0)[0]:
                chunk = os.read(sys.stdin.fileno(), 4096)
                if not chunk:
                    self.fail(RuntimeError('GUARDIAN_STDIN_LOST'))
                    break
                pending += chunk
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    control = json.loads(line)
                    if control['kind'] == 'PING':
                        self.last_ping = time.monotonic()
                        print('{"kind":"HEALTH"}', flush=True)
                    elif control['kind'] == 'STOP':
                        self.stopping = True
                    else:
                        self.fail(RuntimeError('GUARDIAN_CONTROL_REJECTED'))
            if time.monotonic() - self.last_ping > self.config.get('leaseMs', 5000) / 1000:
                self.fail(RuntimeError('GUARDIAN_LEASE_EXPIRED'))
            if time.monotonic() - self.started > self.config.get('timeoutMs', 3600000) / 1000:
                self.fail(RuntimeError('CROSS_DOMAIN_DEADLINE_EXCEEDED'))
            try:
                connection, _ = server.accept()
                handler = threading.Thread(target=self.handle, args=(connection,), daemon=True)
                self.handlers.append(handler)
                handler.start()
            except socket.timeout:
                pass
        cleanup = self.cleanup()
        final_inventory = inventory()
        save(self.directory / 'DOCKER_FINAL_INVENTORY.json', final_inventory)
        if final_inventory != baseline:
            self.fail(RuntimeError('EXTERNAL_CONTAINER_INVENTORY_CHANGED_STOP'))
        # Connected tracers fail their HEALTH lease and reap their own full trees.
        for handler in self.handlers:
            handler.join(3)
        server.close()
        Path(endpoint).unlink()
        result = dict(status='PASS_TEST_ONLY' if not self.failure and cleanup and
                      all(r['complete'] for r in self.requests.values()) else 'NOT_VERIFIED',
                      firstError=self.failure, cleanupConfirmed=cleanup,
                      requests=len(self.requests), completed=sum(r['complete'] for r in self.requests.values()),
                      externalBaselineUnchanged=final_inventory == baseline,
                      automaticRetries=0)
        save(self.directory / 'SESSION_RESULT.json', result)
        print(json.dumps(dict(kind='STOPPED', **result)), flush=True)
        return 0 if result['status'] == 'PASS_TEST_ONLY' else 70


class Remote:
    def __init__(self, endpoint):
        self.socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.socket.settimeout(3)
        self.socket.connect(endpoint)
        self.stream = self.socket.makefile('rwb', buffering=0)

    def call(self, value):
        self.stream.write(canonical(value) + b'\n')
        result = json.loads(self.stream.readline(4 * 1024 * 1024))
        need(result.get('ok'), 'INDEPENDENT_OBSERVER_REJECTED')
        return result


libc = ctypes.CDLL(None, use_errno=True)
libc.ptrace.restype = ctypes.c_long


def ptrace(request, pid, addr=0, data=0):
    result = libc.ptrace(request, pid, ctypes.c_void_p(addr), ctypes.c_void_p(data))
    if result == -1:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return result


def trace(endpoint, argv):
    remote = Remote(endpoint)
    frame_line = sys.stdin.buffer.readline(4 * 1024 * 1024)
    frame = json.loads(frame_line)
    reply = remote.call(dict(kind='HELLO', frame=frame, argv=argv))
    digest = frame['requestDigest']
    journal = Journal(Path(reply['directory']) / (digest + '.linux-events.jsonl'))
    def rpc(kind, **extra):
        return remote.call(dict(kind=kind, requestDigest=digest, **extra))
    input_r, input_w = os.pipe()
    output_r, output_w = os.pipe()
    error_r, error_w = os.pipe()
    root = os.fork()
    if root == 0:
        try:
            os.dup2(input_r, 0)
            os.dup2(output_w, 1)
            os.dup2(error_w, 2)
            for fd in (input_r, input_w, output_r, output_w, error_r, error_w):
                if fd > 2:
                    os.close(fd)
            ptrace(0, 0)
            os.kill(os.getpid(), signal.SIGSTOP)
            os.execve(argv[0], argv, dict(PATH='/usr/bin:/bin', LANG='C.UTF-8', HOME=str(Path(argv[1]).parent)))
        except BaseException:
            os._exit(71)
    os.close(input_r)
    os.close(output_w)
    os.close(error_w)
    active = {}
    records = []
    latest = {}
    buffers = {output_r: b'', error_r: b'', sys.stdin.fileno(): b''}
    result = None
    root_code = None
    last_health = time.monotonic()
    try:
        _, status = os.waitpid(root, 0)
        need(os.WIFSTOPPED(status), 'TRACEME_INITIAL_STOP_MISSING')
        # TRACEFORK/VFORK/CLONE/EXEC/EXIT + EXITKILL. No attach or elevated capability.
        ptrace(0x4200, root, 0, 0x10005e)
        record = identity(root)
        need(record['uid'] == reply['uid'], 'WORKER_UID_MISMATCH')
        active[root] = record
        latest[root] = record
        records.append(record)
        journal.event(dict(kind='CREATE', **record))
        os.write(input_w, frame_line)
        ptrace(7, root)
        while active or len(buffers) > 1:
            if time.monotonic() - last_health > 0.5:
                rpc('HEALTH')
                last_health = time.monotonic()
            for fd in select.select(list(buffers), [], [], 0.01)[0]:
                data = os.read(fd, 65536)
                if not data:
                    del buffers[fd]
                    if fd == sys.stdin.fileno() and active:
                        raise RuntimeError('BRIDGE_STDIN_LOST')
                    continue
                if fd == error_r:
                    journal.event(dict(kind='WORKER_STDERR', bytes=len(data), sha256=sha(data)))
                    raise RuntimeError('WORKER_STDERR_REJECTED')
                buffers[fd] += data
                need(len(buffers[fd]) <= 4 * 1024 * 1024, 'FRAME_LIMIT')
                while b'\n' in buffers[fd]:
                    line, buffers[fd] = buffers[fd].split(b'\n', 1)
                    message = json.loads(line)
                    if fd == sys.stdin.fileno():
                        need(message['kind'] in ('GO', 'STOP'), 'BRIDGE_CONTROL_REJECTED')
                        os.write(input_w, line + b'\n')
                    elif message['kind'] == 'READY':
                        rpc('READY', ready=message)
                        sys.stdout.buffer.write(line + b'\n')
                        sys.stdout.buffer.flush()
                    elif message['kind'] == 'RESULT':
                        need(result is None, 'DUPLICATE_RESULT')
                        result = message
                        journal.event(dict(kind='WORKER_RESULT', exitCode=message['result'].get('exitCode'),
                                           errorCode=message['result'].get('errorCode'),
                                           diagnostic=message['result'].get('diagnostic'),
                                           cleanupStatus=message['result'].get('cleanupStatus')))
                        os.close(input_w)
                        input_w = -1
                    else:
                        raise RuntimeError('WORKER_FRAME_REJECTED')
            while True:
                try:
                    pid, status = os.waitpid(-1, os.WNOHANG | 0x40000000)
                except ChildProcessError:
                    break
                if pid == 0:
                    break
                if os.WIFEXITED(status) or os.WIFSIGNALED(status):
                    need(pid in active, 'EXIT_WITHOUT_CREATE')
                    record = active.pop(pid)
                    record['exitCode'] = os.WEXITSTATUS(status) if os.WIFEXITED(status) else None
                    record['signal'] = os.WTERMSIG(status) if os.WIFSIGNALED(status) else None
                    record['waitStatus'] = status
                    journal.event(dict(kind='EXIT', **record))
                    if pid == root:
                        root_code = record['exitCode']
                    continue
                need(os.WIFSTOPPED(status), 'UNKNOWN_WAIT_STATUS')
                event = status >> 16
                stop_signal = os.WSTOPSIG(status)
                if pid not in active:
                    # A clone's initial stop may be delivered before its parent's fork event.
                    record = identity(pid)
                    record['parentIdentityKey'] = (latest.get(record['tgid'], {}).get('identityKey')
                                                   if record['tgid'] != pid else None)
                    record['parentLinkSource'] = 'KERNEL_TGID_AT_PTRACE_STOP' if record['parentIdentityKey'] else 'AWAIT_FORK_EVENT'
                    active[pid] = record
                    latest[pid] = record
                    records.append(record)
                    journal.event(dict(kind='CREATE', **record))
                if event in (1, 2, 3):
                    child = ctypes.c_ulong()
                    ptrace(0x4201, pid, 0, ctypes.addressof(child))
                    # A short-lived child may already have a terminal wait status when
                    # its parent's fork event arrives. Retain that generation; never re-add it.
                    try:
                        birth = identity(child.value)
                    except FileNotFoundError:
                        birth = latest.get(child.value)
                    need(birth is not None, 'FORK_IDENTITY_MISSING')
                    if child.value not in latest or latest[child.value]['identityKey'] != birth['identityKey']:
                        record = birth
                        active[child.value] = record
                        latest[child.value] = record
                        records.append(record)
                        journal.event(dict(kind='CREATE', **record))
                    latest[child.value]['parentIdentityKey'] = active[pid]['identityKey']
                    journal.event(dict(kind='FORK', parent=active[pid]['identityKey'], child=latest[child.value]['identityKey'], event=event))
                elif event == 4:
                    cmd = Path(f'/proc/{pid}/cmdline').read_bytes().rstrip(b'\0').split(b'\0')
                    args = [arg.decode() for arg in cmd]
                    exe = os.readlink(f'/proc/{pid}/exe')
                    journal.event(dict(kind='EXEC', identityKey=active[pid]['identityKey'], executable=exe))
                    if exe == '/usr/bin/docker' and len(args) > 3 and args[1:4] == ['--host', 'unix:///var/run/docker.sock', 'create']:
                        rpc('NAME', args=args[1:])
                    if exe == '/usr/bin/docker' and len(args) == 6 and args[1:5] == ['--host', 'unix:///var/run/docker.sock', 'rm', '--force']:
                        rpc('BEFORE_REMOVE', name=args[5])
                elif event not in (0, 6):
                    raise RuntimeError('UNSUPPORTED_PTRACE_EVENT')
                deliver = 0 if event or stop_signal in (signal.SIGSTOP, signal.SIGTRAP) else stop_signal
                ptrace(7, pid, 0, deliver)
        need(not active and root_code == 0 and result is not None and
             all(not data for data in buffers.values()), 'WORKER_OR_CAPTURE_INCOMPLETE')
        need(all(r is records[0] or r.get('parentIdentityKey') for r in records), 'LINUX_PARENT_LINK_MISSING')
        proof = dict(complete=True, created=len(records), exited=sum('waitStatus' in r for r in records),
                     rootPid=root, rootExitCode=root_code, eventChainSha256=journal.chain,
                     eventFileSha256=sha(Path(journal.file.name).read_bytes()),
                     identityScheme='boot_id:pid:start_ticks', ptraceOptions='FORK_VFORK_CLONE_EXEC_EXIT_EXITKILL')
        # Allow the already-subscribed daemon event reader to consume its queued destroy event.
        verified = rpc('FINISH', result=result['result'], trace=proof)
        result['result']['windowsLinuxBridge']['independentObservation'] = verified['proof']
        print(json.dumps(result, separators=(',', ':')), flush=True)
        return 0
    except Exception as error:
        first_error = dict(kind='FIRST_ERROR', code=str(error) if isinstance(error, RuntimeError) else type(error).__name__,
                           errno=getattr(error, 'errno', None), rootPid=root)
        journal.event(first_error)
        print(json.dumps(first_error), file=sys.stderr, flush=True)
        try:
            rpc('FAIL', code=first_error['code'] if re.fullmatch(r'[A-Z][A-Z0-9_]{0,100}', first_error['code']) else 'LINUX_TRACE_FAILED')
        except Exception:
            pass
        return 70
    finally:
        if active:
            for pid in list(active):
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            deadline = time.monotonic() + 5
            while active and time.monotonic() < deadline:
                try:
                    pid, status = os.waitpid(-1, os.WNOHANG | 0x40000000)
                except ChildProcessError:
                    break
                if pid == 0:
                    time.sleep(0.01)
                elif os.WIFSTOPPED(status):
                    ptrace(7, pid, 0, signal.SIGKILL)
                else:
                    record = active.pop(pid, {})
                    journal.event(dict(kind='CLEANUP_EXIT', pid=pid, identityKey=record.get('identityKey'), waitStatus=status))
            journal.event(dict(kind='TRACE_CLEANUP', allReaped=not active))
        for fd in (input_w, output_r, error_r):
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass


def cleanup_orphan(config):
    """Only durable reservations made before this Run's traced docker create."""
    events = Path(config['directory']) / 'docker-events.jsonl'
    session = object.__new__(Session)
    session.config = config
    session.names = {}
    if events.exists():
        previous = '0' * 64
        for sequence, line in enumerate(events.read_text().splitlines(), 1):
            item = json.loads(line)
            need(item['sequence'] == sequence and item['previousSha256'] == previous and
                 item['sha256'] == sha(f'{previous}|{sequence}|{item["payloadJson"]}'.encode()), 'CLEANUP_JOURNAL_HASH_REJECTED')
            previous = item['sha256']
            event = json.loads(item['payloadJson'])
            if event['kind'] == 'CONTAINER_RESERVED':
                need(re.fullmatch(r'causetrail-[a-f0-9]{32}', event['name']), 'CLEANUP_NAME_REJECTED')
                session.names[event['name']] = event
    session.journal = Journal(Path(config['directory']) / 'orphan-cleanup.jsonl')
    complete = session.cleanup()
    processes = {}
    for filename in Path(config['directory']).glob('*.linux-events.jsonl'):
        for line in filename.read_text().splitlines():
            event = json.loads(json.loads(line)['payloadJson'])
            if event['kind'] == 'CREATE':
                processes[event['identityKey']] = event
    deadline = time.monotonic() + 5
    while True:
        live = []
        for key, process in processes.items():
            try:
                current = identity(process['pid'])
                if current['identityKey'] == key:
                    live.append(key)
            except FileNotFoundError:
                pass
        if not live or time.monotonic() >= deadline:
            break
        time.sleep(0.02)
    complete = complete and not live
    save(Path(config['directory']) / 'ORPHAN_CLEANUP_RESULT.json', dict(cleanupConfirmed=complete,
         linuxIdentitiesChecked=len(processes), remainingLinuxIdentities=live,
         unknownExitCodesAreNotSuccess=True, status='PASS_TEST_ONLY' if complete else 'NOT_VERIFIED'))
    return 0 if complete else 70


def main():
    mode = sys.argv[1]
    if mode in ('session', 'cleanup'):
        config = checked_config(sys.argv[2])
        return Session(config).run() if mode == 'session' else cleanup_orphan(config)
    need(mode == 'connect' and len(sys.argv) >= 6, 'OBSERVER_MODE_REJECTED')
    need(sha(Path(__file__).read_bytes()) == sys.argv[2], 'OBSERVER_SOURCE_HASH_MISMATCH')
    return trace(sys.argv[3], sys.argv[4:])


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        print(json.dumps(dict(kind='FIRST_ERROR', code=str(error) if isinstance(error, RuntimeError) else type(error).__name__,
                              errno=getattr(error, 'errno', None))), file=sys.stderr, flush=True)
        sys.exit(70)
