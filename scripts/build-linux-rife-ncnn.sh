#!/usr/bin/env bash
# Build the complete Linux Vulkan backend without depending on a system NCNN.
set -euo pipefail
out=${1:?expected output tar.gz path}
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
repo=styler00dollar/VapourSynth-RIFE-ncnn-Vulkan
tag=r9_mod_v33
raw="https://raw.githubusercontent.com/$repo/$tag"
fetch() {
  local path=$1 sha=$2 url=${3:-$raw/$1}
  mkdir -p "$(dirname "$stage/$path")"
  curl --fail --location --retry 3 --silent --show-error "$url" -o "$stage/$path"
  echo "$sha  $stage/$path" | sha256sum -c -
}

fetch librife.so 18a00a5e3ac90a5dfcfdf85fdb81d977381a5a2560a4c45dbe9a469d007b1886 \
  "https://github.com/$repo/releases/download/$tag/librife_linux_x86-64.so"
fetch LICENSE d37437f9a9276c5b5f966a4a314c8b08128b06d3fa5b7b5716b8db489dc4136a
lite=models/rife-v4.22_lite_ensembleFalse
high=models/rife-v4.26_ensembleFalse
fetch "$lite/flownet.bin" 792da5d62937199886bf8bb781ab8e0eddf663854d57e4a43cd7b32e4e81b29b
fetch "$lite/flownet.param" 091119e19a5891a5477de8f90b3c9e979baece5ee57c27d4e4138a6cc2552cc3
fetch "$high/flownet.bin" 94d58e30b75d7c7609cfa6f3bdad524deddd14f5f75e85c36d2f827ef5c64731
fetch "$high/flownet.param" 79f16c28903f93f8308f0c4c947f8c7e0c17d99a57b85473e5f298dd578d137b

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
