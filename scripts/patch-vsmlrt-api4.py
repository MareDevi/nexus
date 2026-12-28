#!/usr/bin/env python3
"""Port AmusementClub/vs-mlrt vstrt, vsncnn, and vsov from VapourSynth API 3 to API 4.

VapourSynth R81+ removed API 3 plugin support completely, while API 4 works across
all VapourSynth releases from R55 through R81+.
"""

from __future__ import annotations

import argparse
import re
from pathlib import Path


def apply_common_api4_transforms(text: str) -> str:
    # Headers
    text = text.replace("#include <VapourSynth.h>", "#include <VapourSynth4.h>")
    text = text.replace("#include <VSHelper.h>", "#include <VSHelper4.h>")

    # Types & helpers
    text = re.sub(r"\bVSNodeRef\b", "VSNode", text)
    text = re.sub(r"\bVSFrameRef\b", "VSFrame", text)
    text = re.sub(r"\bVSFuncRef\b", "VSFunction", text)
    text = re.sub(r"\bisConstantFormat\s*\(", "vsh::isConstantVideoFormat(", text)
    text = re.sub(r"\bint64ToIntS\s*\(", "vsh::int64ToIntS(", text)
    text = re.sub(r"\bvs_bitblt\s*\(", "vsh::bitblt(", text)
    text = re.sub(r"\bvs_aligned_malloc\s*<", "vsh::vsh_aligned_malloc<", text)
    text = re.sub(r"\bvs_aligned_free\s*\(", "vsh::vsh_aligned_free(", text)

    # VSVideoInfo::format is a value struct in API 4, not a pointer
    text = text.replace("->format->", "->format.")
    text = re.sub(
        r"vsapi->newVideoFrame\(\s*d->out_vi->format,",
        "vsapi->newVideoFrame(&d->out_vi->format,",
        text,
    )
    text = text.replace("vsapi->getFrameFormat(", "vsapi->getVideoFrameFormat(")
    text = text.replace("vsapi->getFramePropsRW(", "vsapi->getFramePropertiesRW(")

    # registerFormat -> queryVideoFormat
    text = re.sub(
        r"([A-Za-z0-9_>-]+)->format\s*=\s*vsapi->registerFormat\(\s*cm(Gray|RGB)\s*,([^;]+)\);",
        r"vsapi->queryVideoFormat(&\1->format, cf\2,\3);",
        text,
    )

    # Map & property API renames
    renames = [
        ("vsapi->propNumElements(", "vsapi->mapNumElements("),
        ("vsapi->propNumKeys(", "vsapi->mapNumKeys("),
        ("vsapi->propGetKey(", "vsapi->mapGetKey("),
        ("vsapi->propGetType(", "vsapi->mapGetType("),
        ("vsapi->propGetNode(", "vsapi->mapGetNode("),
        ("vsapi->propGetDataSize(", "vsapi->mapGetDataSize("),
        ("vsapi->propGetData(", "vsapi->mapGetData("),
        ("vsapi->propGetInt(", "vsapi->mapGetInt("),
        ("vsapi->propGetFloat(", "vsapi->mapGetFloat("),
        ("vsapi->propGetFunc(", "vsapi->mapGetFunction("),
        ("vsapi->propSetIntArray(", "vsapi->mapSetIntArray("),
        ("vsapi->propSetInt(", "vsapi->mapSetInt("),
        ("vsapi->propSetFloat(", "vsapi->mapSetFloat("),
        ("vsapi->propSetFrame(", "vsapi->mapSetFrame("),
        ("vsapi->setError(", "vsapi->mapSetError("),
        ("vsapi->getError(", "vsapi->mapGetError("),
        ("vsapi->freeFunc(", "vsapi->freeFunction("),
        ("vsapi->getCoreInfo2(", "vsapi->getCoreInfo("),
    ]
    for old, new in renames:
        text = text.replace(old, new)

    # callFunc(f, in, out, core, vsapi) -> callFunction(f, in, out)
    text = re.sub(
        r"vsapi->callFunc\(([^,]+),([^,]+),([^,]+),\s*core,\s*vsapi\)",
        r"vsapi->callFunction(\1,\2,\3)",
        text,
    )

    # propSetData(..., paReplace|paAppend) -> mapSetData(..., dtBinary, maReplace|maAppend)
    # Upstream vsmlrt.py calls .decode() on Version()["path"] and DeviceProperties()["name"],
    # expecting bytes as returned by VapourSynth API 3.
    text = re.sub(
        r"vsapi->propSetData\(([^;]+?),\s*pa(Replace|Append)\s*\)",
        r"vsapi->mapSetData(\1, dtBinary, ma\2)",
        text,
        flags=re.S,
    )

    # Remaining paReplace / paAppend
    text = re.sub(r"\bpaReplace\b", "maReplace", text)
    text = re.sub(r"\bpaAppend\b", "maAppend", text)

    # logMessage(mtWarning, msg) -> logMessage(mtWarning, msg, core)
    text = re.sub(
        r"vsapi->logMessage\(\s*(mt\w+)\s*,\s*([^,)]+)\)",
        r"vsapi->logMessage(\1, \2, core)",
        text,
    )

    # GetFrame signature: void **instanceData -> void *instanceData
    text = re.sub(
        r"(static const VSFrame \*VS_CC \w+GetFrame\([\s\S]*?)void \*\*instanceData,",
        r"\1void *instanceData,",
        text,
    )
    text = text.replace("static_cast<vsTrtData *>(*instanceData)", "static_cast<vsTrtData *>(instanceData)")
    text = text.replace("static_cast<vsNcnnData *>(*instanceData)", "static_cast<vsNcnnData *>(instanceData)")
    text = text.replace("static_cast<OVData *>(*instanceData)", "static_cast<OVData *>(instanceData)")
    text = text.replace("static_cast<vsOvData *>(*instanceData)", "static_cast<vsOvData *>(instanceData)")

    return text


def patch_create_filter_to_api4(text: str, get_frame_fn: str, free_fn: str) -> str:
    pattern = re.compile(
        r"vsapi->createFilter\(\s*in,\s*out,\s*\"Model\",\s*\w+Init,\s*"
        + re.escape(get_frame_fn)
        + r",\s*"
        + re.escape(free_fn)
        + r",\s*fmParallel,\s*0,\s*d\.release\(\),\s*core\s*\);",
        re.S,
    )
    replacement = (
        "std::vector<VSFilterDependency> deps;\n"
        "    deps.reserve(d->nodes.size());\n"
        "    for (const auto & node : d->nodes) {\n"
        "        deps.push_back(VSFilterDependency { node, rpStrictSpatial });\n"
        "    }\n"
        "    const VSVideoInfo out_vi_copy = *d->out_vi;\n"
        f"    vsapi->createVideoFilter(out, \"Model\", &out_vi_copy, {get_frame_fn}, {free_fn}, "
        "fmParallel, deps.data(), static_cast<int>(deps.size()), d.release(), core);"
    )
    out, count = pattern.subn(replacement, text, count=1)
    if count != 1:
        raise RuntimeError(f"failed to patch createFilter for {get_frame_fn} (matches={count})")
    return out


def patch_plugin_init_to_api4(text: str, plugin_kind: str) -> str:
    # Replace VapourSynthPluginInit signature
    text, n = re.subn(
        r"VS_EXTERNAL_API\(void\)\s+VapourSynthPluginInit\(\s*"
        r"VSConfigPlugin\s+configFunc,\s*"
        r"VSRegisterFunction\s+registerFunc,\s*"
        r"VSPlugin\s*\*plugin\s*\)",
        "VS_EXTERNAL_API(void) VapourSynthPluginInit2(\n"
        "    VSPlugin *plugin,\n"
        "    const VSPLUGINAPI *vspapi\n"
        ")",
        text,
        count=1,
    )
    if n != 1:
        raise RuntimeError(f"failed to patch VapourSynthPluginInit in {plugin_kind}")

    # configFunc(..., VAPOURSYNTH_API_VERSION, 1, plugin) -> vspapi->configPlugin(..., VS_MAKE_VERSION(3, 1), VAPOURSYNTH_API_VERSION, 0, plugin)
    text, n = re.subn(
        r"configFunc\(([\s\S]*?)VAPOURSYNTH_API_VERSION,\s*1,\s*plugin\s*\);",
        r"vspapi->configPlugin(\1VS_MAKE_VERSION(3, 1), VAPOURSYNTH_API_VERSION, 0, plugin);",
        text,
        count=1,
    )
    if n != 1:
        raise RuntimeError(f"failed to patch configFunc in {plugin_kind}")

    # registerFunc("Model", args, create, nullptr, plugin) -> vspapi->registerFunction("Model", args_vnode, "clip:vnode;", create, nullptr, plugin)
    text = text.replace('"clips:clip[];"', '"clips:vnode[];"')
    text = re.sub(
        r'registerFunc\("Model",([\s\S]*?),\s*(\w+Create),\s*nullptr,\s*plugin\s*\);',
        r'vspapi->registerFunction("Model",\1, "clip:vnode;", \2, nullptr, plugin);',
        text,
        count=1,
    )
    text = re.sub(
        r'registerFunc\("Version",\s*"",\s*getVersion,\s*nullptr,\s*plugin\s*\);',
        'vspapi->registerFunction("Version", "", "any", getVersion, nullptr, plugin);',
        text,
        count=1,
    )
    text = re.sub(
        r'registerFunc\("DeviceProperties",\s*"device_id:int:opt;",\s*getDeviceProp,\s*nullptr,\s*plugin\s*\);',
        'vspapi->registerFunction("DeviceProperties", "device_id:int:opt;", "any", getDeviceProp, nullptr, plugin);',
        text,
        count=1,
    )
    text = re.sub(
        r'registerFunc\("AvailableDevices",\s*"",\s*availableDevices,\s*nullptr,\s*plugin\s*\);',
        'vspapi->registerFunction("AvailableDevices", "", "devices:data[];", availableDevices, nullptr, plugin);',
        text,
        count=1,
    )

    return text


def patch_vstrt(root: Path) -> None:
    for hdr in ("vstrt/utils.h", "vstrt/inference_helper.h"):
        p = root / hdr
        p.write_text(apply_common_api4_transforms(p.read_text(encoding="utf-8")), encoding="utf-8")

    cpp_path = root / "vstrt/vs_tensorrt.cpp"
    text = apply_common_api4_transforms(cpp_path.read_text(encoding="utf-8"))
    text = re.sub(r"static void VS_CC vsTrtInit\([\s\S]*?\n\}\n", "", text, count=1)
    text = patch_create_filter_to_api4(text, "vsTrtGetFrame", "vsTrtFree")
    text = patch_plugin_init_to_api4(text, "vstrt")
    cpp_path.write_text(text, encoding="utf-8")
    print(f"Patched vstrt -> VapourSynth API 4 ({cpp_path})")


def patch_vsncnn(root: Path) -> None:
    onnx2ncnn = root / "vsncnn/onnx2ncnn.cpp"
    onnx2ncnn.write_text(
        apply_common_api4_transforms(onnx2ncnn.read_text(encoding="utf-8")), encoding="utf-8"
    )

    cpp_path = root / "vsncnn/vs_ncnn.cpp"
    text = apply_common_api4_transforms(cpp_path.read_text(encoding="utf-8"))
    text = re.sub(r"static void VS_CC vsNcnnInit\([\s\S]*?\n\}\n", "", text, count=1)
    text = patch_create_filter_to_api4(text, "vsNcnnGetFrame", "vsNcnnFree")
    text = patch_plugin_init_to_api4(text, "vsncnn")
    cpp_path.write_text(text, encoding="utf-8")
    print(f"Patched vsncnn -> VapourSynth API 4 ({cpp_path})")


def patch_vsov(root: Path) -> None:
    cpp_path = root / "vsov/vs_openvino.cpp"
    text = apply_common_api4_transforms(cpp_path.read_text(encoding="utf-8"))
    text = text.replace('": (" + type + ")"', '": (" + std::to_string(type) + ")"')
    text = re.sub(r"static void VS_CC vsOvInit\([\s\S]*?\n\}\n", "", text, count=1)
    text = patch_create_filter_to_api4(text, "vsOvGetFrame", "vsOvFree")
    text = patch_plugin_init_to_api4(text, "vsov")
    cpp_path.write_text(text, encoding="utf-8")
    print(f"Patched vsov -> VapourSynth API 4 ({cpp_path})")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("vsmlrt_root", type=Path, help="Path to AmusementClub/vs-mlrt checkout")
    parser.add_argument(
        "--targets",
        nargs="+",
        default=["vstrt", "vsncnn", "vsov"],
        choices=["vstrt", "vsncnn", "vsov"],
    )
    args = parser.parse_args()

    for target in args.targets:
        if target == "vstrt":
            patch_vstrt(args.vsmlrt_root)
        elif target == "vsncnn":
            patch_vsncnn(args.vsmlrt_root)
        elif target == "vsov":
            patch_vsov(args.vsmlrt_root)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
