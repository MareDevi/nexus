# Third-Party MPV Shaders & Runtime Licenses

Nexus's own source code is licensed under the [MIT License](../../LICENSE).
The 49 GLSL / hook user shaders bundled under `assets/shaders/` (and embedded into the `nexus-mpv` binary at build time) remain under their respective upstream open-source licenses:

## Bundled Shaders

- **Anime4K** (`Anime4K_AutoDownscalePre_x2.glsl`, `Anime4K_AutoDownscalePre_x4.glsl`): Public Domain (Unlicense) — https://github.com/bloc97/Anime4K
- **Anime4K** (all other 37 `Anime4K_*.glsl` files): MIT License, Copyright (c) 2019-2021 bloc97 — https://github.com/bloc97/Anime4K
- **ArtCNN** (`ArtCNN_C4F16.glsl`, `ArtCNN_C4F32.glsl`): MIT License, Copyright (c) 2024 Joao Chrisostomo, Kacper Michajłow — https://github.com/Artoriuz/ArtCNN
- **Chroma From Luma (`CfL_Prediction`)** (`CfL_Prediction.glsl`, `CfL_Prediction_Lite.glsl`): MIT License, Copyright (c) 2023 João Chrisóstomo — https://github.com/Artoriuz/glsl-chroma-from-luma-prediction
- **adaptive-sharpen** (`adaptive-sharpen.glsl`): BSD-2-Clause License, Copyright (c) 2015-2021 bacondither (mpv port by igv) — https://gist.github.com/igv/8a77e4eb8276753b54bb94c1c50c317e
- **FSRCNNX** (`FSRCNNX_x2_16-0-4-1.glsl`): LGPL-3.0-or-later, Copyright (C) 2017-2021 igv — https://github.com/igv/FSRCNN-TensorFlow
- **RAVU** (`ravu-lite-ar-r4.hook`, `ravu-zoom-ar-r3.hook`): LGPL-3.0-or-later — https://github.com/bjin/mpv-prescalers
- **SSimDownscaler** (`SSimDownscaler.glsl`): LGPL-3.0-or-later — https://gist.github.com/igv/36508af3ffc84410fe39761d6969be10
- **SSimSuperRes** (`SSimSuperRes.glsl`): LGPL-3.0-or-later (by Shiandow, mpv port by igv) — https://gist.github.com/igv/2364ffa6e81540f29cb7ab4c9bc05b6b

## LGPL-3.0-or-later Compliance Note

The five LGPL-3.0-or-later shaders (`FSRCNNX_x2_16-0-4-1.glsl`, `ravu-lite-ar-r4.hook`, `ravu-zoom-ar-r3.hook`, `SSimDownscaler.glsl`, `SSimSuperRes.glsl`) are embedded at build time from `assets/shaders/` and materialized at runtime for `libmpv`. Full unmodified source files are included in this repository, and because Nexus is open-source under the MIT License, users may modify or replace any shader under `assets/shaders/` and rebuild Nexus, or override shader pipelines directly in Nexus settings / custom mpv configuration. The full text of the GNU Lesser General Public License v3.0 is available at https://www.gnu.org/licenses/lgpl-3.0.txt.

## Dynamically Linked System Libraries

- **GTK 4**: LGPL-2.1-or-later (dynamically linked).
- **libmpv**: Dynamically linked via `-lmpv`. Upstream mpv is licensed under GPL-2.0-or-later (or LGPL-2.1-or-later when built without GPL components); most Linux distributions ship `libmpv` built with GPL components enabled. Portable packages (such as AppImage or Flatpak) that bundle a GPL-enabled `libmpv` are distributed subject to the corresponding upstream license terms.
