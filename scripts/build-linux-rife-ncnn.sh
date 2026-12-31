#!/usr/bin/env bash
# Build the complete Linux Vulkan backend without depending on a system NCNN.
set -euo pipefail
out=${1:?expected output tar.gz path}
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
python3 "$(dirname "$0")/stage-rife-ncnn.py" linux "$stage"

cp -L "$(gcc -print-file-name=libgomp.so.1)" "$stage/libgomp.so.1"
if [[ -f /usr/share/doc/libgomp1/copyright ]]; then
  cp /usr/share/doc/libgomp1/copyright "$stage/libgomp.COPYRIGHT"
else
  cp /usr/share/licenses/gcc/RUNTIME.LIBRARY.EXCEPTION "$stage/"
fi
patchelf --set-rpath '$ORIGIN' "$stage/librife.so"
python3 -c 'import ctypes,sys; ctypes.CDLL(sys.argv[1])' "$stage/librife.so"
mkdir -p "$(dirname "$out")"
tar -czf "$out" -C "$stage" .
