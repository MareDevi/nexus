<div align="center">
  <img src="assets/nexus.png" alt="Nexus Logo" width="120" height="120" />
  <h1>Nexus</h1>
  <p>基于 NSH、Rust 与 <code>libmpv</code> 构建的原生 <strong>Emby</strong> / <strong>Jellyfin</strong> 媒体客户端。</p>
  <p>
    <a href="README.md">English</a> | <strong>简体中文</strong>
  </p>
  <p>
    <a href="https://github.com/maredevi/nexus/actions/workflows/ci.yml"><img src="https://github.com/maredevi/nexus/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/maredevi/nexus/releases/latest"><img src="https://img.shields.io/github/v/release/maredevi/nexus?sort=semver" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/maredevi/nexus" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/platform-Linux%20(GTK%204.16%2B)-blue" alt="Platform: Linux (GTK 4.16+)" />
  </p>
</div>

## 简介与核心特性

Nexus 结合了原生桌面壳层（[NSH](https://nsh.dev)）、Rust 原生扩展与 `libmpv` 播放引擎，为 Emby 与 Jellyfin 用户提供流畅的媒体库浏览与高质量本地视频播放体验。

- **Emby 与 Jellyfin 双后端**：共享 MediaBrowser 协议核心与独立适配器，支持多服务器配置与系统凭据安全存储（Windows 凭据管理器，Linux `secret-tool` 与本地回退）。
- **局域网自动发现**：内置 UDP `7359` 双探针，自动发现局域网内的 Emby 与 Jellyfin 服务器。
- **Linux 原生 `libmpv` 播放体验**：
  - 优先采用 Wayland DMA-BUF / HDR 视频平面并自动回退至 `GtkGLArea`，全屏切换时保持 SDR 输出与视频宽高比。
  - 支持直连播放、内封与外挂字幕、音轨切换、章节与 MediaSegments 片头/片尾跳过，以及自定义 `mpv` 配置目录与字体目录。
- **内置 Shader 管线**：二进制内嵌 49 个社区 GLSL / Hook Shader，提供 8 套内置预设、自定义管线编排与快捷键切换。
- **中英双语与诊断面板**：内置简体中文（`zh-CN`）与英文（`en`）界面，并提供结构化诊断日志查看与导出，方便定位播放与连接问题。

## 平台支持与运行依赖

正式发行包面向 **Linux x86_64**。**Windows x64** 目前提供实验性源码构建。

### Windows 开发预览

安装 mise、Visual Studio C++ 生成工具和 Windows SDK。在仓库根目录用 PowerShell 运行以下命令。

```powershell
mise install
mise run dev
```

首次运行 `dev`、`check:types` 或 `build` 任务时，mise 会下载并校验 [libmpv 0.42.0 官方 x64 LGPL 包](https://github.com/mpv-player/mpv/releases/tag/v0.42.0)，缓存到 `.nsh/libmpv-0.42.0`。播放器使用 D3D11 和 DirectComposition 合成 SDR 与 HDR10 画面（并通过 `libplacebo` 映射杜比视界）及控制栏，可在播放统计中查看实际硬解与 HDR 输出状态。Windows 安装包尚未提供。

新凭据存入 Windows 凭据管理器。系统拒绝写入或单条凭据超过 2560 字节时，保存会失败。

### Linux 运行环境要求

- **GTK 4.16+**（`libgtk-4`）
- **`libmpv`**（运行时动态链接）
- **Wayland**（推荐，支持 DMA-BUF / HDR）或 X11 回退

常见发行版运行时依赖安装示例：

```sh
# Fedora 41+（需启用 RPM Fusion Free 以安装 mpv-libs）
sudo dnf install gtk4 mpv-libs

# Arch Linux
sudo pacman -S gtk4 mpv
```

> **Ubuntu 24.04 / Debian 12 用户提示**：这些系统默认官方源的 GTK 版本为 4.14 或更低。由于 AppImage 同样依赖宿主系统的 GTK 4.16+ 与 `libmpv`，建议在旧版系统上使用 **Flatpak** 安装包（若当前版本包含 `.flatpak` bundle），或在提供 GTK 4.16+ 的发行版（如 Fedora 41+、Arch Linux、Debian testing/sid、Ubuntu 25.04+）上运行。

## 安装方式

前往 [GitHub Releases](https://github.com/maredevi/nexus/releases/latest) 下载最新的 Linux 安装包：

| 格式 | 适用场景 | 使用方式 |
| --- | --- | --- |
| **AppImage**（`.AppImage`） | 绝大多数 Linux 发行版 | `chmod +x Nexus-*.AppImage && ./Nexus-*.AppImage` |
| **Arch Linux**（`.pkg.tar.zst` / `PKGBUILD`） | Arch Linux 及衍生发行版 | `sudo pacman -U ./Nexus-*.pkg.tar.zst`（或用 `PKGBUILD` 执行 `makepkg -si`） |
| **Debian / Ubuntu**（`.deb`） | Debian testing / Ubuntu 25.04+ | `sudo apt install ./Nexus-*.deb` |
| **Fedora / RHEL**（`.rpm`） | Fedora 41+ | `sudo dnf install ./Nexus-*.rpm` |
| **Flatpak**（`.flatpak` / manifest） | 沙箱化桌面安装 | `flatpak install --user ./Nexus-*.flatpak` |
| **便携压缩包**（`.tar.gz`） | 手动解压 / 自定义部署 | 解压后直接运行内置可执行文件 |

可使用随版本发布的校验文件验证完整性：

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing
```

## 本地开发与构建

项目使用 [mise](https://mise.jdx.dev) 统一管理开发工具链（`nsh`、`rust`、`oxlint`）与常用任务。

### 1. 安装系统编译依赖

```sh
# Fedora 41+（需启用 RPM Fusion Free）
sudo dnf install gtk4-devel mpv-libs-devel wayland-devel wayland-protocols-devel pkgconf-pkg-config gcc gcc-c++ clang

# Arch Linux
sudo pacman -S gtk4 mpv wayland wayland-protocols pkgconf base-devel
```

### 2. 安装工具链并启动开发模式

```sh
mise install

# 启动带热更新与详细日志的开发宿主
mise run dev
```

### 常用开发任务

| 命令 | 说明 |
| --- | --- |
| `mise run check` | 运行 TSX 类型检查（`nsh check`）、视觉字面量检查（`scripts/check-visuals`）与 Rust 检查 |
| `mise run check:rust` | 对全部 3 个 Rust 扩展 crate 执行 `cargo check` |
| `mise run test` | 运行隔离 XDG 无头应用测试（`scripts/test-isolated`）与 Rust 单元测试 |
| `mise run test:rust` | 对全部 3 个 Rust 扩展 crate 执行 `cargo test` |
| `mise run build` | 打包应用并编译为 QuickJS 字节码（`nsh build`） |
| `mise run package -- --target linux` | 打包 Linux 发行产物（支持 `--format appimage` / `deb` / `rpm` / `flatpak`） |

## 仓库目录结构

```text
.
├── App.tsx                       # 应用入口
├── src/
│   ├── app/                      # 应用外壳、路由与媒体源注册
│   ├── components/               # 通用 UI 组件
│   ├── features/                 # 连接、媒体库、详情、播放器与设置页面
│   ├── lib/                      # MediaBrowser 协议核心（Emby/Jellyfin）、配置与状态
│   ├── sources/                  # 播放源适配器（Emby、Jellyfin）
│   └── theme/                    # 主题 token 与视觉基础定义
├── ext/
│   ├── nexus-mpv/                # libmpv 播放核心和 Wayland、GTK、D3D11 视频后端
│   ├── nexus-native/             # 原生服务扩展（blocking、cache、config、device、
│   │                             #   diagnostics、discovery、oauth、secret、storage）
│   └── nexus-diagnostics/        # 共享结构化诊断日志 crate（SQLite 存储）
├── assets/
│   ├── nexus.png                 # 应用图标
│   └── shaders/                  # 49 个内置 GLSL/Hook Shader 与 THIRD_PARTY_LICENSES.md
├── locales/                      # en.json 与 zh-CN.json 多语言文案
├── scripts/                      # 隔离测试脚本与视觉字面量检查脚本
├── mise.toml                     # 工具链与任务配置
└── nsh.json                      # NSH 应用清单
```

## 内置 Shader 来源与致谢

### 内置 Shader 来源

`assets/shaders/` 中收录的 49 个 Shader 均来自开源社区的 `mpv` 用户着色器，完整版权与合规声明见 [assets/shaders/THIRD_PARTY_LICENSES.md](assets/shaders/THIRD_PARTY_LICENSES.md)：

- **[Anime4K](https://github.com/bloc97/Anime4K)**（bloc97）— MIT License（其中 `Anime4K_AutoDownscalePre_x2/x4.glsl` 为 Public Domain / Unlicense）
- **[ArtCNN](https://github.com/Artoriuz/ArtCNN)**（Artoriuz）— MIT License
- **[Chroma From Luma（`CfL_Prediction`）](https://github.com/Artoriuz/glsl-chroma-from-luma-prediction)**（Artoriuz）— MIT License
- **[adaptive-sharpen](https://gist.github.com/igv/8a77e4eb8276753b54bb94c1c50c317e)**（bacondither，igv 移植至 mpv）— BSD-2-Clause License
- **[FSRCNNX](https://github.com/igv/FSRCNN-TensorFlow)**（igv）— LGPL-3.0-or-later
- **[RAVU（`mpv-prescalers`）](https://github.com/bjin/mpv-prescalers)**（bjin）— LGPL-3.0-or-later
- **[SSimDownscaler](https://gist.github.com/igv/36508af3ffc84410fe39761d6969be10) & [SSimSuperRes](https://gist.github.com/igv/2364ffa6e81540f29cb7ab4c9bc05b6b)**（Shiandow / igv）— LGPL-3.0-or-later

### 参考与致谢项目

感谢在 Nexus 设计与开发过程中参考和使用的以下优秀开源项目与工具：

- **[Mutsumi](https://github.com/MutsumiUniverse/Mutsumi)** — Emby/Jellyfin 客户端参考与灵感来源
- **[Tsukimi](https://github.com/tsukinaha/tsukimi)** — Linux GTK 4 + mpv Emby/Jellyfin 客户端参考与灵感来源
- **[ip-as-logo-skill](https://github.com/s1dashu/ip-as-logo-skill)** — 用于 Nexus 图标与 IP 视觉形象设计

### 核心生态与底层依赖

- **[NSH](https://nsh.dev)** 与 **[nsh-shadcn](https://github.com/caoxing9/nsh-shadcn)** — 原生桌面 TSX 运行时与 UI 组件库
- **[mpv](https://mpv.io)**（`libmpv`）、**[GTK 4](https://www.gtk.org)** / **[gtk4-rs](https://gtk-rs.org)** 与 **[wl-proxy](https://crates.io/crates/wl-proxy)** — 视频播放与 Linux Wayland / GTK 原生渲染
- **[Emby](https://emby.media)** 与 **[Jellyfin](https://jellyfin.org)** — 媒体服务器平台
- **[弹弹play开放弹幕网络](https://www.dandanplay.com)**（`www.dandanplay.com`）— 弹幕剧集匹配与弹幕数据服务提供方
- **[mise](https://mise.jdx.dev)** — 可复现的工具链与任务管理

## 开源协议

Nexus 项目本体源码采用 **[MIT License](LICENSE)** 开源。

- `assets/shaders/` 中内置的第三方 Shader 继续遵循各自上游开源协议（MIT、Public Domain、BSD-2-Clause 与 LGPL-3.0-or-later），详见 [assets/shaders/THIRD_PARTY_LICENSES.md](assets/shaders/THIRD_PARTY_LICENSES.md)。
- 在 Linux 运行时，Nexus 动态链接 **GTK 4**（LGPL-2.1-or-later）与 **`libmpv`**（Linux 发行版通常默认启用 GPL-2.0-or-later 组件）。若独立发行包（如 AppImage 或 Flatpak）捆绑了启用 GPL 组件的 `libmpv`，该组合发行包将同时遵循对应上游许可条款。
