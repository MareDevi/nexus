<div align="center">
  <img src="assets/nexus.png" alt="Nexus Logo" width="120" height="120" />
  <h1>Nexus</h1>
  <p>A native media client for <strong>Emby</strong> and <strong>Jellyfin</strong>, built with NSH, Rust, and <code>libmpv</code>.</p>
  <p>
    <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <a href="https://github.com/maredevi/nexus/actions/workflows/ci.yml"><img src="https://github.com/maredevi/nexus/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/maredevi/nexus/releases/latest"><img src="https://img.shields.io/github/v/release/maredevi/nexus?sort=semver" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/maredevi/nexus" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/platform-Linux%20(GTK%204.16%2B)-blue" alt="Platform: Linux (GTK 4.16+)" />
  </p>
</div>

## Overview & Features

Nexus pairs a native desktop shell ([NSH](https://nsh.dev)) with custom Rust extensions and `libmpv` to deliver fast library browsing and high-quality local video playback for Emby and Jellyfin servers.

- **Emby & Jellyfin Support**: Shared MediaBrowser protocol core with dedicated Emby and Jellyfin adapters, multi-server profiles, and secure credential storage (Windows Credential Manager or Linux `secret-tool` with local fallback).
- **LAN Auto-Discovery**: Dual-probe UDP `7359` discovery for finding Emby and Jellyfin servers on your local network.
- **Native `libmpv` Playback on Linux**:
  - Wayland DMA-BUF / HDR video surface with automatic fallback to `GtkGLArea`, preserving SDR output and aspect ratio across fullscreen transitions.
  - Direct playback with embedded and external subtitles, audio track switching, intro/outro chapter & MediaSegments skipping, and custom `mpv` config / font directory overrides.
- **Built-in Shader Pipeline**: 49 bundled GLSL / hook shaders embedded into the binary, 8 curated presets, custom pipeline builder, and configurable keyboard shortcuts.
- **Bilingual UI & Diagnostics**: Built-in English (`en`) and Simplified Chinese (`zh-CN`) localization, plus structured diagnostics logging and export for playback and server troubleshooting.

## Platform Support & Requirements

Release packages target **Linux x86_64**. Experimental **Windows x64** builds are available from source.

### Windows development preview

Install mise, Visual Studio C++ Build Tools and the Windows SDK. Run these commands in PowerShell from the checkout.

```powershell
mise install
mise run dev
```

The `dev`, `check:types` and `build` tasks download and verify the [official libmpv 0.42.0 x64 LGPL build](https://github.com/mpv-player/mpv/releases/tag/v0.42.0) on first use and cache it under `.nsh/libmpv-0.42.0`. The player uses D3D11 and DirectComposition to composite SDR and HDR10 video (plus Dolby Vision mapping via `libplacebo`) with the playback controls. Check playback statistics for the active decoder and HDR output status. Windows installers are still pending.

New credentials go to Windows Credential Manager. Saving fails if Windows rejects the write or a single credential exceeds 2560 bytes.

### Linux runtime requirements

- **GTK 4.16+** (`libgtk-4`)
- **`libmpv`** (dynamic library linked at runtime)
- **Wayland** (recommended for DMA-BUF / HDR) or X11 fallback

Example dependency installation on common distributions:

```sh
# Fedora 41+ (with RPM Fusion Free enabled for mpv-libs)
sudo dnf install gtk4 mpv-libs

# Arch Linux
sudo pacman -S gtk4 mpv
```

> **Note for Ubuntu 24.04 / Debian 12 users**: Their default system repositories ship GTK 4.14 or older. Because the AppImage also relies on host GTK 4.16+ and `libmpv`, use the **Flatpak** bundle (when available) or run on a distribution providing GTK 4.16+ (such as Fedora 41+, Arch Linux, Debian testing/sid, or Ubuntu 25.04+).

## Installation

Download the latest Linux packages from [GitHub Releases](https://github.com/maredevi/nexus/releases/latest):

| Format | Best for | Usage |
| --- | --- | --- |
| **AppImage** (`.AppImage`) | Most Linux distributions | `chmod +x Nexus-*.AppImage && ./Nexus-*.AppImage` |
| **Arch Linux** (`.pkg.tar.zst` / `PKGBUILD`) | Arch Linux & derivatives | `sudo pacman -U ./Nexus-*.pkg.tar.zst` (or `makepkg -si` with `PKGBUILD`) |
| **Debian / Ubuntu** (`.deb`) | Debian testing / Ubuntu 25.04+ | `sudo apt install ./Nexus-*.deb` |
| **Fedora / RHEL** (`.rpm`) | Fedora 41+ | `sudo dnf install ./Nexus-*.rpm` |
| **Flatpak** (`.flatpak` / manifest) | Sandboxed desktop install | `flatpak install --user ./Nexus-*.flatpak` |
| **Portable Tarball** (`.tar.gz`) | Manual install / custom setups | Extract and run the bundled executable |

Verify downloads against the published checksums:

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing
```

## Development & Build

Nexus uses [mise](https://mise.jdx.dev) to manage its development toolchain (`nsh`, `rust`, `oxlint`) and tasks.

### 1. Install system build dependencies

```sh
# Fedora 41+ (with RPM Fusion Free enabled)
sudo dnf install gtk4-devel mpv-libs-devel wayland-devel wayland-protocols-devel pkgconf-pkg-config gcc gcc-c++ clang

# Arch Linux
sudo pacman -S gtk4 mpv wayland wayland-protocols pkgconf base-devel
```

### 2. Install toolchain & run

```sh
mise install

# Launch the development host with hot reload and verbose logs
mise run dev
```

### Common Tasks

| Command | Description |
| --- | --- |
| `mise run check` | Run TSX type checking (`nsh check`), visual literal guard (`scripts/check-visuals`), and Rust checks |
| `mise run check:rust` | Run `cargo check` across all three Rust extension crates |
| `mise run test` | Run isolated headless app tests (`scripts/test-isolated`) and Rust unit tests |
| `mise run test:rust` | Run `cargo test` across all three Rust extension crates |
| `mise run build` | Bundle the app and compile to QuickJS bytecode (`nsh build`) |
| `mise run package -- --target linux` | Package Linux artifacts (`--format appimage`, `deb`, `rpm`, or `flatpak`) |

## Project Structure

```text
.
├── App.tsx                       # Application entry point
├── src/
│   ├── app/                      # App shell, routing, and catalog wiring
│   ├── components/               # Reusable UI components
│   ├── features/                 # Connect, library, detail, player, and settings screens
│   ├── lib/                      # MediaBrowser protocol core (Emby/Jellyfin), config, and stores
│   ├── sources/                  # Source adapters (Emby, Jellyfin)
│   └── theme/                    # Theme tokens and visual primitives
├── ext/
│   ├── nexus-mpv/                # Shared libmpv core and Wayland, GTK and D3D11 surfaces
│   ├── nexus-native/             # Native services nshm crate (blocking, cache, config, device,
│   │                             #   diagnostics, discovery, oauth, secret, storage)
│   └── nexus-diagnostics/        # Shared structured diagnostics crate (SQLite-backed)
├── assets/
│   ├── nexus.png                 # Application icon
│   └── shaders/                  # 49 bundled GLSL/hook shaders + THIRD_PARTY_LICENSES.md
├── locales/                      # en.json and zh-CN.json translations
├── scripts/                      # Isolated test runner and visual literal checker
├── mise.toml                     # Toolchain and task definitions
└── nsh.json                      # NSH application manifest
```

## Bundled Shaders & Acknowledgments

### Bundled Shaders

All 49 shaders under `assets/shaders/` are open-source community shaders for `mpv`. See [assets/shaders/THIRD_PARTY_LICENSES.md](assets/shaders/THIRD_PARTY_LICENSES.md) for full copyright and compliance notices.

- **[Anime4K](https://github.com/bloc97/Anime4K)** by bloc97 — MIT License (`Anime4K_AutoDownscalePre_x2/x4.glsl`: Public Domain / Unlicense)
- **[ArtCNN](https://github.com/Artoriuz/ArtCNN)** by Artoriuz — MIT License
- **[Chroma From Luma (`CfL_Prediction`)](https://github.com/Artoriuz/glsl-chroma-from-luma-prediction)** by Artoriuz — MIT License
- **[adaptive-sharpen](https://gist.github.com/igv/8a77e4eb8276753b54bb94c1c50c317e)** by bacondither (mpv port by igv) — BSD-2-Clause License
- **[FSRCNNX](https://github.com/igv/FSRCNN-TensorFlow)** by igv — LGPL-3.0-or-later
- **[RAVU (`mpv-prescalers`)](https://github.com/bjin/mpv-prescalers)** by bjin — LGPL-3.0-or-later
- **[SSimDownscaler](https://gist.github.com/igv/36508af3ffc84410fe39761d6969be10) & [SSimSuperRes](https://gist.github.com/igv/2364ffa6e81540f29cb7ab4c9bc05b6b)** by Shiandow / igv — LGPL-3.0-or-later

### Referenced & Inspiring Projects

Thanks to the following projects and tools referenced during the design and development of Nexus:

- **[Mutsumi](https://github.com/MutsumiUniverse/Mutsumi)** — Emby/Jellyfin client reference and inspiration
- **[Tsukimi](https://github.com/tsukinaha/tsukimi)** — Linux GTK 4 + mpv Emby/Jellyfin client reference and inspiration
- **[ip-as-logo-skill](https://github.com/s1dashu/ip-as-logo-skill)** — Used during the Nexus icon and IP visual design process

### Core Ecosystem & Dependencies

- **[NSH](https://nsh.dev)** & **[nsh-shadcn](https://github.com/caoxing9/nsh-shadcn)** — Native desktop TSX runtime and UI component library
- **[mpv](https://mpv.io)** (`libmpv`), **[GTK 4](https://www.gtk.org)** / **[gtk4-rs](https://gtk-rs.org)**, and **[wl-proxy](https://crates.io/crates/wl-proxy)** — Video playback and native Linux Wayland/GTK rendering
- **[Emby](https://emby.media)** & **[Jellyfin](https://jellyfin.org)** — Media server platforms
- **[DanDanPlay Open Danmaku Network](https://www.dandanplay.com)** (`www.dandanplay.com`) — Danmaku episode matching and comment data provider
- **[mise](https://mise.jdx.dev)** — Reproducible toolchain and task management

## License

Nexus's own source code is licensed under the **[MIT License](LICENSE)**.

- Bundled third-party shaders under `assets/shaders/` remain under their respective upstream open-source licenses (MIT, Public Domain, BSD-2-Clause, and LGPL-3.0-or-later); see [assets/shaders/THIRD_PARTY_LICENSES.md](assets/shaders/THIRD_PARTY_LICENSES.md).
- At runtime on Linux, Nexus dynamically links against **GTK 4** (LGPL-2.1-or-later) and **`libmpv`** (typically built with GPL-2.0-or-later components by Linux distributions). Standalone release bundles that include a GPL-enabled `libmpv` are distributed subject to the corresponding upstream license terms.
