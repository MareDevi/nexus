# Nexus 开发指南

[返回首页](../README.zh-CN.md) · [English](development.md) · [发布流程](releasing.md)

在仓库根目录运行下列命令。开发模式下不检查应用更新。正式 Windows 签名与打包见[发布流程](releasing.md)。

## Windows x64

安装 mise、Visual Studio C++ 生成工具和 Windows SDK。在仓库根目录用 PowerShell 运行以下命令。

```powershell
mise install
mise run dev
```

首次运行 `dev`、`check:types` 或 `build` 任务时，mise 会下载并校验 [libmpv 0.42.0 官方 x64 LGPL 包](https://github.com/mpv-player/mpv/releases/tag/v0.42.0)，缓存到 `.nsh/libmpv-0.42.0`。播放器使用 D3D11 和 DirectComposition 合成 SDR 与 HDR10 画面（并通过 `libplacebo` 映射杜比视界）及控制栏，可在播放统计中查看实际硬解与 HDR 输出状态。

新凭据存入 Windows 凭据管理器。系统拒绝写入或单条凭据超过 2560 字节时，保存会失败。

项目使用 [mise](https://mise.jdx.dev) 统一管理开发工具链（`nsh`、`rust`、`oxlint`）与常用任务。

## Linux · 安装系统编译依赖

```sh
# Fedora 41+（需启用 RPM Fusion Free）
sudo dnf install gtk4-devel mpv-libs-devel wayland-devel wayland-protocols-devel pkgconf-pkg-config gcc gcc-c++ clang

# Arch Linux
sudo pacman -S gtk4 mpv wayland wayland-protocols pkgconf base-devel clang
```

## 安装工具链并启动开发模式

```sh
mise install

# 启动带热更新与详细日志的开发宿主
mise run dev
```

## 常用开发任务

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
├── packaging/aur/                # Arch 双包配方模板
├── scripts/                      # 隔离测试脚本与视觉字面量检查脚本
├── mise.toml                     # 工具链与任务配置
└── nsh.json                      # NSH 应用清单
```
