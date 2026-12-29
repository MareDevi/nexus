#!/usr/bin/env bash
# NSH's generic Linux metadata omits the libmpv dependency of our native extension.
set -euo pipefail
deb=${1:?NSH deb required}
out=${2:?RPM output directory required}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

dpkg-deb -R "$deb" "$tmp/root"
sed -i 's/^Depends:.*/Depends: libgtk-4-1 (>= 4.16), libmpv2/' "$tmp/root/DEBIAN/control"
install -Dm644 LICENSE assets/shaders/THIRD_PARTY_LICENSES.md -t "$tmp/root/usr/share/licenses/nexus"
dpkg-deb --build --root-owner-group "$tmp/root" "$deb"
dpkg-deb -f "$deb" Depends | grep -F libmpv2

cat > "$tmp/nexus.spec" <<EOF
%global debug_package %{nil}
Name: nexus
Version: $(dpkg-deb -f "$deb" Version)
Release: 1
Summary: Native Emby and Jellyfin desktop player
License: MIT
Requires: gtk4 >= 4.16
Requires: mpv-libs

%description
Nexus plays media from Emby and Jellyfin servers using libmpv.

%install
mkdir -p "%{buildroot}"
cp -a "$tmp/root/usr" "%{buildroot}/"

%files
/usr/bin/Nexus
/usr/lib/moe.maredevi.nexus
/usr/share/applications/moe.maredevi.nexus.desktop
/usr/share/icons/hicolor/*/apps/moe.maredevi.nexus.png
/usr/share/metainfo/moe.maredevi.nexus.metainfo.xml
%license /usr/share/licenses/nexus
EOF
rpmbuild -bb --define "_topdir $tmp/rpm" "$tmp/nexus.spec"
mkdir -p "$out"
cp "$tmp"/rpm/RPMS/x86_64/*.rpm "$out/"
