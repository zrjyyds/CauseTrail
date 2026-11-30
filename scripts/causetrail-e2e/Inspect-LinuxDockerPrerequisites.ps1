#requires -Version 5.1
# Read-only inventory. Invoking this starts the existing Ubuntu distribution.
# No sudo, Docker daemon request, container, download, install, or model call.
$ErrorActionPreference='Stop'
if($args.Count -ne 0){throw 'EXACT_NO_ARGUMENTS_REQUIRED'}
$query=@'
import json,os,shutil,stat
row={'scope':'READ_ONLY_EXISTING_UBUNTU_NO_DOCKER_DISPATCH','uid':os.getuid(),'gid':os.getgid(),'tools':{n:shutil.which(n) for n in ['docker','node','python3','git','pwsh','sudo']}}
try:
 s=os.stat('/var/run/docker.sock');row['dockerSocket']={'type':'socket' if stat.S_ISSOCK(s.st_mode) else 'OTHER','uid':s.st_uid,'gid':s.st_gid,'mode':oct(stat.S_IMODE(s.st_mode)),'readable':os.access('/var/run/docker.sock',os.R_OK),'writable':os.access('/var/run/docker.sock',os.W_OK)}
except OSError as e:row['dockerSocket']={'errorCode':e.errno}
print(json.dumps(row))
'@
& 'C:\Windows\System32\wsl.exe' --distribution Ubuntu --exec /usr/bin/python3 -c $query
if($LASTEXITCODE -ne 0){throw 'LINUX_READONLY_INVENTORY_FAILED'}
