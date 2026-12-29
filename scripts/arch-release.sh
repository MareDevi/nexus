#!/usr/bin/env bash
set -euo pipefail
version=${1:?release version required}
tarball=${2:?Linux tarball required}
out=${3:?output directory required}
mkdir -p "$out"/{nexus-player-bin,nexus-player-git}
sum=$(sha256sum "$tarball" | cut -d' ' -f1)
template=packaging/aur/nexus-player-bin.in
sed -e "s/@VERSION@/${version//-/_}/g" -e "s/@UPSTREAM@/$version/g" -e "s/@SHA256@/$sum/g" \
    "$template" > "$out/nexus-player-bin/PKGBUILD"
{
    sed "s/@GIT_VERSION@/${version//-/_}.r0.g$(git rev-parse --short HEAD)/" packaging/aur/nexus-player-git.in
    echo
    sed -n '/^package() {/,$p' "$template"
} > "$out/nexus-player-git/PKGBUILD"
