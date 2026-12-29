<div align="center">
  <img src="assets/nexus.png" alt="Nexus Logo" width="120" height="120" />
  <h1>Nexus</h1>
  <p><strong>Your Emby and Jellyfin libraries on one home screen</strong></p>
  <p>Cross-server browsing · Native HDR · Real-time RIFE interpolation · 49 bundled shaders</p>
  <p>
    <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <a href="https://github.com/MareDevi/nexus/actions/workflows/ci.yml"><img src="https://github.com/MareDevi/nexus/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/MareDevi/nexus/releases/latest"><img src="https://img.shields.io/github/v/release/MareDevi/nexus?sort=semver" alt="Latest Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/MareDevi/nexus" alt="License: MIT" /></a>
    <img src="https://img.shields.io/badge/Windows-x64-0078D4" alt="Windows x64" />
    <img src="https://img.shields.io/badge/Linux-x86__64-blue" alt="Linux x86_64" />
  </p>
  <p><a href="https://github.com/MareDevi/nexus/releases"><strong>Download Nexus</strong></a> · <a href="#install">Installation</a> · <a href="docs/development.md">Development</a></p>
</div>

![Nexus home with Continue Watching and recently added movies](screenshots/home.png)

## One search across your Emby and Jellyfin libraries

Keep films on a Jellyfin server and follow a series on Emby? Turn on **Cross-server browsing** to bring Continue Watching, Next Up, recent additions and libraries together on one home screen. Switch back to a single server at any time. If one server goes offline, you can keep browsing the others and retry just the failed connection.

- **Find a title.** Search every server or just the current one. Nexus groups matches using IDs from TMDB, IMDb and TVDB, keeps the sources available and separates results when their IDs conflict.
- **Pick a version.** Compare video quality, audio tracks and subtitles, then pin a favorite. Choose the 4K copy at home and a smaller encode when you travel.
- **Choose a route.** Add LAN and reverse proxy addresses for the same server. Test them in parallel or let Nexus choose a route. It checks the server identity before sending credentials.

![CITY THE ANIMATION episode list, playback options and cast](screenshots/detail.png)

## Native HDR playback on Windows and Wayland

Nexus plays video through **libmpv**. Open playback statistics during a film to see which hardware decoder is active and whether the player is outputting HDR.

| Platform | Video output |
| --- | --- |
| **Windows x64** | D3D11 and DirectComposition combine video and controls. With system HDR enabled on a compatible display, a 10-bit DXGI swap chain carries HDR10 in PQ and BT.2020. |
| **Linux · Wayland** | Under a color-managed compositor, fullscreen playback can send PQ video to a dedicated Wayland surface via DMA-BUF. GTK controls stay in SDR, keeping menus at normal brightness when you seek. |

HDR output depends on the source, display, drivers and system settings. SDR playback is available on both platforms, with an X11 fallback on Linux.

![Fullscreen video with subtitles, timeline and playback controls](screenshots/player.png)

## Real-time RIFE AI frame interpolation

Find a slow camera pan and compare three modes in **Settings → RIFE Interpolation**. Off preserves the original cadence. Native Smooth reduces judder without an extra download. AI Interpolation uses RIFE to synthesize intermediate frames at **2× the source frame rate** or a target of **60 fps**.

- Depending on the system and GPU, Nexus can use TensorRT, NCNN Vulkan, OpenVINO or DirectML. Download a matching pack, build the inference cache and run a self-test directly in the app.
- Balanced uses RIFE v4.22 Lite and High Quality uses v4.26. AI interpolation needs a compatible inference backend and a libmpv build with VapourSynth support.
- Sources above 1080p bypass AI by default. Sustained frame drops trigger a temporary switch to Native Smooth for the current episode, preserving your global preference.

## 49 bundled shaders and 8 presets

For a soft, heavily compressed anime episode, press **Ctrl+6** to try Anime4K Mode A, then **Ctrl+0** to compare it with mpv's scaler. Switch during playback and Nexus remembers your last choice.

| Default shortcut | Try it on | Processing |
| --- | --- | --- |
| Ctrl+0 | A reference frame | Disable extra shaders and keep mpv's high-quality scaling and debanding |
| Ctrl+1 | Mixed libraries | RAVU-Zoom upscaling, CfL chroma reconstruction and SSimDownscaler |
| Ctrl+2 | Lower-resolution live action | FSRCNNX super-resolution with CfL and SSimDownscaler |
| Ctrl+3 | A laptop on battery | Lightweight CfL, SSimDownscaler and SSimSuperRes |
| Ctrl+4 / Ctrl+5 | Animated line art | ArtCNN C4F32 for quality or C4F16 for lower GPU load |
| Ctrl+6 / Ctrl+7 | Older anime or cleaner modern sources | Anime4K Mode A for restoration or Mode B for a softer pass |

In **Quality & Shaders**, clone a preset, arrange denoising, line repair, scaling and sharpening in your preferred order, and assign a shortcut. You can also point Nexus to an existing mpv directory to load `mpv.conf`, `input.conf`, shaders and fonts. The external configuration takes over presets and shortcuts.

![Quality and shader settings with built-in presets and custom shortcut controls](screenshots/settings.png)

## From one episode to the next

- **Playback.** Choose embedded or external subtitles, switch audio tracks and jump between chapters. Skip intros and credits when the server supplies segment markers. Adjust when the next episode prompt appears and how long it counts down.
- **Danmaku.** Match episodes with DanDanPlay or correct a match manually. Online matching shares the title, season, episode and duration with the selected service.
- **Watch history.** Connect Bangumi, AniList or MyAnimeList and choose how much of an episode to watch before syncing progress. Failed submissions stay in a local retry queue.

<a id="install"></a>

## Download and install

Choose a release whose name starts with **Nexus v** on [GitHub Releases](https://github.com/MareDevi/nexus/releases). The separate `ai-packs` releases contain optional interpolation components available from within Nexus.

| System | Installation and updates |
| --- | --- |
| **Windows x64** | **Run `*-windows-x86_64-Setup.exe`** for the recommended per-user install. For a portable copy, extract the entire ZIP into an empty folder and run `Nexus.exe`. Both include libmpv 0.42.0. |
| **Linux x86_64** | Install the matching `.deb` or `.rpm`, or unpack the `.tar.gz`. Make the AppImage executable; to update it, quit Nexus and replace the file manually. |
| **Arch Linux** | Install the `.pkg.tar.zst` package directly. Once published to the AUR, `nexus-player-bin` installs the stable binary and `nexus-player-git` builds from main (pick one; both conflict with the older `nexus-bin` package). |

**Windows updates.** Upgrade manually once from an older beta. Release builds with the built-in updater check daily while idle. Disable automatic checks or check manually in Settings → About. Downloads start after confirmation. Once verified, install on restart or on quit. Keep personal files outside the app folder. If Nexus finds extra files, it directs you to a manual update.

**Linux requirements.** GTK 4.16+ and `libmpv.so.2` are required, including for AppImage. Linux builds do not use the built-in updater. The `flatpak-manifest.tar.gz` archive contains build inputs. Only a separate `.flatpak` bundle can be installed directly with Flatpak.

On first launch, choose a discovered LAN server or enter its address, then sign in to Emby or Jellyfin. For playback problems, copy environment details from Settings → About and include playback statistics. Remove private addresses and account details from logs before [opening an issue](https://github.com/MareDevi/nexus/issues).

[Development guide](docs/development.md) · [Release guide](docs/releasing.md) · [Shader licenses](assets/shaders/THIRD_PARTY_LICENSES.md)

<details>
<summary>Bundled Shaders & Acknowledgments</summary>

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

- **[Mutsumi](https://github.com/MutsumiUniverse/Mutsumi)** — A library that uses `wl-proxy` to embed mpv in GTK 4. It inspired how Nexus displays mpv video on Wayland.
- **[Tsukimi](https://github.com/tsukinaha/tsukimi)** — Linux GTK 4 + mpv Emby/Jellyfin client reference and inspiration
- **[ip-as-logo-skill](https://github.com/s1dashu/ip-as-logo-skill)** — Used during the Nexus icon and IP visual design process

### Core Ecosystem & Dependencies

- **[NSH](https://nsh.dev)** & **[nsh-shadcn](https://github.com/caoxing9/nsh-shadcn)** — Native desktop TSX runtime and UI component library
- **[mpv](https://mpv.io)** (`libmpv`), **[GTK 4](https://www.gtk.org)** / **[gtk4-rs](https://gtk-rs.org)**, and **[wl-proxy](https://crates.io/crates/wl-proxy)** — Video playback and native Linux Wayland/GTK rendering
- **[Emby](https://emby.media)** & **[Jellyfin](https://jellyfin.org)** — Media server platforms
- **[DanDanPlay Open Danmaku Network](https://www.dandanplay.com)** (`www.dandanplay.com`) — Danmaku episode matching and comment data provider
- **[mise](https://mise.jdx.dev)** — Reproducible toolchain and task management

</details>

## License

Nexus's own source code is licensed under the **[MIT License](LICENSE)**.

- Bundled third-party shaders under `assets/shaders/` remain under their respective upstream open-source licenses (MIT, Public Domain, BSD-2-Clause, and LGPL-3.0-or-later). See [assets/shaders/THIRD_PARTY_LICENSES.md](assets/shaders/THIRD_PARTY_LICENSES.md).
- At runtime on Linux, Nexus dynamically links against **GTK 4** (LGPL-2.1-or-later) and **`libmpv`** (typically built with GPL-2.0-or-later components by Linux distributions). Standalone release bundles that include a GPL-enabled `libmpv` are distributed subject to the corresponding upstream license terms.
- Windows packages include the [x64 LGPL build of libmpv 0.42.0](https://github.com/mpv-player/mpv/releases/tag/v0.42.0).
