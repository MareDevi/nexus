<div align="center">
  <img src="assets/nexus.png" alt="Nexus Logo" width="120" height="120" />
  <h1>Nexus</h1>
  <p><strong>把分散的 Emby 和 Jellyfin 片库放在同一个首页</strong></p>
  <p>多服务器聚合 · 原生 HDR · RIFE 实时 AI 插帧 · 49 个内置着色器</p>
  <p>
    <a href="README.md">English</a> | <strong>简体中文</strong>
  </p>
  <p>
    <a href="https://github.com/MareDevi/nexus/actions/workflows/ci.yml"><img src="https://github.com/MareDevi/nexus/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/MareDevi/nexus/releases/latest"><img src="https://img.shields.io/github/v/release/MareDevi/nexus?sort=semver" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/MareDevi/nexus" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Windows-x64-0078D4" alt="Windows x64" />
    <img src="https://img.shields.io/badge/Linux-x86__64-blue" alt="Linux x86_64" />
  </p>
  <p><a href="https://github.com/MareDevi/nexus/releases"><strong>下载 Nexus</strong></a> · <a href="#install">安装与更新</a> · <a href="docs/development.zh-CN.md">开发指南</a></p>
</div>

![Nexus 首页 · 从继续观看回到上次的进度，或浏览最近入库的电影](screenshots/home.png)

## 服务器聚合模式 · 搜一次，选想看的版本

家里的 Jellyfin 存着电影，另一台 Emby 上还有没追完的剧。打开 **跨服务器聚合浏览**，两台服务器的「继续观看」「下一集」「最近入库」和媒体库就会出现在同一个首页。也可以随时切回单台服务器。某台暂时离线时，其他片库仍可浏览，稍后单独重试失败项即可。

- **找片**　搜索范围可选全部服务器或当前服务器。Nexus 参考 TMDB、IMDb、TVDB 等条目标识归并同一作品，保留各个来源。标识有冲突的结果会分开显示。
- **选版**　在详情页对比画质、音轨和字幕，挑出喜欢的版本并固定。比如在家看 4K 原盘，出门时换成更省流量的版本。
- **选线路**　为同一服务器添加局域网和反向代理地址，并发测速或自动择优。Nexus 会先核对服务器身份，再发送凭据。

![剧集详情 · CITY THE ANIMATION 的分集、播放版本与演职员](screenshots/detail.png)

## Windows 和 Wayland 原生 HDR 播放

Nexus 用 **libmpv** 播放视频。看 HDR 电影时，打开播放统计就能查看实际使用的硬件解码器和 HDR 输出状态。

| 平台 | 视频输出 |
| --- | --- |
| **Windows x64** | D3D11 与 DirectComposition 合成视频和控件。开启系统 HDR 后，在兼容显示器上通过 10 位 DXGI 交换链输出 HDR10，使用 PQ 和 BT.2020。 |
| **Linux · Wayland** | 在支持色彩管理的合成器上，全屏播放可通过 DMA-BUF 将 PQ 视频送到独立的 Wayland 表面。GTK 控件保持 SDR 亮度，拖动进度条时菜单不会随高光一起变亮。 |

HDR 输出取决于片源、显示器、驱动和系统设置。也可以使用 SDR 播放，Linux 另有 X11 兼容路径。

![全屏播放 · 字幕、时间轴和底部播放控件](screenshots/player.png)

## RIFE 实时 AI 插帧

挑一个镜头缓慢横移的片段，在 **设置 → RIFE 补帧** 里试试三种模式。选「关闭」保留原始帧率，选「原生流畅」可在不下载扩展包的情况下改善低帧率画面的顿挫。选「AI 补帧」则由 RIFE 在相邻帧之间合成新画面，目标可设为 **2 倍帧率** 或 **60 fps**。

- 按硬件和系统选择 TensorRT、NCNN Vulkan、OpenVINO 或 DirectML。可在应用内下载匹配的扩展包、预建推理缓存并运行自检。
- 均衡模式使用 RIFE v4.22 Lite，高画质模式使用 v4.26。AI 插帧需要支持 VapourSynth 的 libmpv 和兼容的推理后端。
- 默认跳过超过 1080p 的片源。持续掉帧时，本集会暂时退回「原生流畅」，保留全局偏好。

## 49 个内置着色器，8 种预设

放大一集画面模糊的老番时，按 **Ctrl+6** 试试 Anime4K Mode A，再按 **Ctrl+0** 对照 mpv 的默认缩放效果。播放中可以直接切换，Nexus 会记住上次的选择。

| 默认快捷键 | 适合的片源或场景 | 处理方案 |
| --- | --- | --- |
| Ctrl+0 | 原始画面对照 | 关闭额外着色器，保留 mpv 高质量缩放与去色带 |
| Ctrl+1 | 日常混合片源 | RAVU-Zoom 放大、CfL 色度重建、SSimDownscaler 缩小 |
| Ctrl+2 | 低分辨率实拍电影 | FSRCNNX 超分，配合 CfL 和 SSimDownscaler |
| Ctrl+3 | 笔记本电池供电 | 轻量组合 CfL、SSimDownscaler 和 SSimSuperRes |
| Ctrl+4 / Ctrl+5 | 动画线条放大 | ArtCNN C4F32 高画质 / C4F16 轻量 |
| Ctrl+6 / Ctrl+7 | 老番修复 / 清晰新番 | Anime4K Mode A 强化修复 / Mode B 柔和修复 |

在 **画质与着色器** 里复制预设，按顺序组合降噪、线条修复、放大和锐化步骤，再绑定自己的快捷键。已有 mpv 配置的用户可指定外部目录，加载其中的 `mpv.conf`、`input.conf`、着色器和字体。此时内置预设与快捷键会停用。

![画质与着色器设置 · 切换内置预设、绑定快捷键或新建自定义组合](screenshots/settings.png)

## 从这一集追到下一集

- **连播与跳过**　选择内封或外挂字幕，切换音轨和章节。片源提供片段标记时可跳过片头片尾，也能调整下一集提示时机与倒计时。
- **弹幕**　可通过弹弹play 匹配剧集，也可以手动纠正匹配。在线匹配会向服务方发送片名、集数、时长等信息。
- **观影同步**　按需绑定 Bangumi、AniList 或 MyAnimeList，设置自动同步进度的观看阈值。发送失败的记录可在本地队列重试。

<a id="install"></a>

## 下载安装

从 [GitHub Releases](https://github.com/MareDevi/nexus/releases) 选择以 **Nexus v** 开头的应用发行版。`ai-packs` 是补帧扩展包，可在应用内按需下载。

| 系统 | 安装与更新 |
| --- | --- |
| **Windows x64** | **推荐下载 `*-windows-x86_64-Setup.exe`**，按当前用户安装。便携版用户可将 ZIP 整包解压到独立空目录，运行 `Nexus.exe`。两者均附带 libmpv 0.42.0。 |
| **Linux x86_64** | 选择对应发行版的 `.deb` 或 `.rpm`，也可解压 `.tar.gz`。AppImage 需要执行权限，升级时退出程序并手动替换文件。 |
| **Arch Linux** | 可直接安装 `.pkg.tar.zst` 软件包。AUR 发布后，`nexus-player-bin` 使用稳定版二进制，`nexus-player-git` 从 main 编译（二选一，安装时留意与旧包 `nexus-bin` 的冲突）。 |

**Windows 更新**　从旧 beta 升级需手动安装一次。带内置更新器的正式版默认每天在空闲时检查一次，可在「设置 → 关于」关闭或手动检查。确认后才下载，校验通过后可选择立即重启或退出时安装。请把私人文件放在程序目录外，目录混有其他文件时会提示手动更新。

**Linux 运行环境**　需要 GTK 4.16+ 和 `libmpv.so.2`，AppImage 也依赖这两项。Linux 各包都不使用内置更新器。`flatpak-manifest.tar.gz` 是构建清单和源归档，只有 `.flatpak` 文件可直接作为 Flatpak 安装包使用。

首次打开时，选择局域网自动发现的服务器或手动填写地址，登录 Emby 或 Jellyfin 即可浏览。遇到播放问题，可从「设置 → 关于」复制环境信息，附上播放统计并在[反馈问题](https://github.com/MareDevi/nexus/issues)前删去日志里的私人地址和账号信息。

[开发指南](docs/development.zh-CN.md) · [发布流程](docs/releasing.md) · [第三方着色器许可](assets/shaders/THIRD_PARTY_LICENSES.md)

<details>
<summary>内置 Shader 来源与致谢</summary>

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

- **[Mutsumi](https://github.com/MutsumiUniverse/Mutsumi)** — 基于 `wl-proxy` 的 GTK 4 视频播放库。Nexus 在 Wayland 下将 mpv 画面嵌入 GTK 4 的实现参考了该项目。
- **[Tsukimi](https://github.com/tsukinaha/tsukimi)** — Linux GTK 4 + mpv Emby/Jellyfin 客户端参考与灵感来源
- **[ip-as-logo-skill](https://github.com/s1dashu/ip-as-logo-skill)** — 用于 Nexus 图标与 IP 视觉形象设计

### 核心生态与底层依赖

- **[NSH](https://nsh.dev)** 与 **[nsh-shadcn](https://github.com/caoxing9/nsh-shadcn)** — 原生桌面 TSX 运行时与 UI 组件库
- **[mpv](https://mpv.io)**（`libmpv`）、**[GTK 4](https://www.gtk.org)** / **[gtk4-rs](https://gtk-rs.org)** 与 **[wl-proxy](https://crates.io/crates/wl-proxy)** — 视频播放与 Linux Wayland / GTK 原生渲染
- **[Emby](https://emby.media)** 与 **[Jellyfin](https://jellyfin.org)** — 媒体服务器平台
- **[弹弹play开放弹幕网络](https://www.dandanplay.com)**（`www.dandanplay.com`）— 弹幕剧集匹配与弹幕数据服务提供方
- **[mise](https://mise.jdx.dev)** — 可复现的工具链与任务管理

</details>

## 开源协议

Nexus 项目本体源码采用 **[MIT License](LICENSE)** 开源。

- `assets/shaders/` 中内置的第三方 Shader 继续遵循各自上游开源协议（MIT、Public Domain、BSD-2-Clause 与 LGPL-3.0-or-later），详见 [assets/shaders/THIRD_PARTY_LICENSES.md](assets/shaders/THIRD_PARTY_LICENSES.md)。
- 在 Linux 运行时，Nexus 动态链接 **GTK 4**（LGPL-2.1-or-later）与 **`libmpv`**（Linux 发行版通常默认启用 GPL-2.0-or-later 组件）。若独立发行包（如 AppImage 或 Flatpak）捆绑了启用 GPL 组件的 `libmpv`，该组合发行包将同时遵循对应上游许可条款。
- Windows 版随附 [libmpv 0.42.0 的 x64 LGPL 构建](https://github.com/mpv-player/mpv/releases/tag/v0.42.0)。
