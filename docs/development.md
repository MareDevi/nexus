# Developing Nexus

[Back to Nexus](../README.md) · [简体中文](development.zh-CN.md) · [Release process](releasing.md)

Run commands from the repository root. Development builds skip app updates. See [Releasing Nexus](releasing.md) for signed Windows packages.

## Windows x64

Install mise, Visual Studio C++ Build Tools and the Windows SDK. Run these commands in PowerShell from the checkout.

```powershell
mise install
mise run dev
```

The `dev`, `check:types` and `build` tasks download and verify the [official libmpv 0.42.0 x64 LGPL build](https://github.com/mpv-player/mpv/releases/tag/v0.42.0) on first use and cache it under `.nsh/libmpv-0.42.0`. The player uses D3D11 and DirectComposition to composite SDR and HDR10 video (plus Dolby Vision mapping via `libplacebo`) with the playback controls. Check playback statistics for the active decoder and HDR output status.

New credentials go to Windows Credential Manager. Saving fails if Windows rejects the write or a single credential exceeds 2560 bytes.

Nexus uses [mise](https://mise.jdx.dev) to manage its development toolchain (`nsh`, `rust`, `oxlint`) and tasks.

## Linux · Install system build dependencies

```sh
# Fedora 41+ (with RPM Fusion Free enabled)
sudo dnf install gtk4-devel mpv-libs-devel wayland-devel wayland-protocols-devel pkgconf-pkg-config gcc gcc-c++ clang

# Arch Linux
sudo pacman -S gtk4 mpv wayland wayland-protocols pkgconf base-devel clang
```

## Install toolchain & run

```sh
mise install

# Launch the development host with hot reload and verbose logs
mise run dev
```

## Common tasks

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
├── packaging/aur/                # Binary and VCS recipe templates
├── scripts/                      # Isolated test runner and visual literal checker
├── mise.toml                     # Toolchain and task definitions
└── nsh.json                      # NSH application manifest
```
