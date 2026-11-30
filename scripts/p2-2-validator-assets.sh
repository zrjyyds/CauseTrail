#!/usr/bin/env bash
set -euo pipefail

mode=$1
manifest=$2
manifest_sha=$3
root=$4
[[ $# == 4 && ( $mode == check || $mode == deploy ) && $manifest_sha =~ ^[0-9a-f]{64}$ ]]
[[ $root =~ ^/home/zrj/causetrail/user-p2-2-[0-9a-f]{12}/validator-assets$ ]]
[[ $(id -un) == zrj && $(realpath -e -- /home/zrj/causetrail) == /home/zrj/causetrail ]]
[[ -f $manifest && ! -L $manifest ]]
check_sha() { local result; result=$(sha256sum -- "$2"); [[ ${result%% *} == "$1" ]]; }
check_sha "$manifest_sha" "$manifest"
declare -A seen
while IFS=$'\t' read -r sha bytes file source extra; do
  [[ -z $extra && $sha =~ ^[0-9a-f]{64}$ && $bytes =~ ^[0-9]+$ ]]
  case "$file" in trusted/ttl-compiler.mjs|generic-compile.mjs|generic-candidate-worker.mjs|generic-candidate-adapter.mjs) ;; *) exit 1 ;; esac
  [[ ! ${seen[$file]+x} ]]
  if [[ $file == trusted/ttl-compiler.mjs ]]; then
    [[ $source == /home/zrj/causetrail/docker-validator-recovery-20261115/validator-assets/trusted/ttl-compiler.mjs ]]
  else
    [[ $source == /mnt/d/MiniCode/minicode-reproduction/outputs/causetrail-p2-2-final-*/candidate/validator-assets/"$file" ]]
  fi
  seen[$file]=1
  filename=$root/$file
  if [[ $mode == deploy ]]; then filename=$source; fi
  [[ -f $filename && ! -L $filename && $(realpath -e -- "$filename") == "$filename" ]]
  [[ $(stat -c %s -- "$filename") == "$bytes" ]]
  check_sha "$sha" "$filename"
  if [[ $mode == check ]]; then [[ $(stat -c '%U:%G:%a:%h' -- "$filename") == zrj:zrj:400:1 ]]; fi
done < "$manifest"
[[ ${#seen[@]} == 4 ]]
if [[ $mode == deploy ]]; then
  umask 077
  version_root=$(dirname -- "$root")
  mkdir -- "$version_root"
  mkdir -- "$root" "$root/trusted"
  while IFS=$'\t' read -r sha bytes file source; do
    ( set -o noclobber; cat -- "$source" > "$root/$file" )
    chmod 400 -- "$root/$file"
  done < "$manifest"
  chmod 500 -- "$root/trusted" "$root" "$version_root"
  echo VALIDATOR_ASSETS_STAGED_IN_NEW_DIRECTORY
else
  for directory in "$(dirname -- "$root")" "$root" "$root/trusted"; do
    [[ $(stat -c '%U:%G:%a' -- "$directory") == zrj:zrj:500 ]]
  done
  [[ $(find "$root" -mindepth 1 | wc -l) == 5 ]]
  echo VALIDATOR_ASSET_BYTES_AND_MODES_VERIFIED
fi
