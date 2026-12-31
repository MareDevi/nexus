"""Stage pinned native RIFE plugins and matching Vulkan graphs for AI packs."""
import hashlib
import os
import shutil
from pathlib import Path
import subprocess
import sys

REPO = "styler00dollar/VapourSynth-RIFE-ncnn-Vulkan"
TAG = "r9_mod_v33"
PLUGINS = {
    "linux": ("librife.so", "librife_linux_x86-64.so", "18a00a5e3ac90a5dfcfdf85fdb81d977381a5a2560a4c45dbe9a469d007b1886"),
    "windows": ("librife.dll", "librife_windows_x86-64.dll", "36a25b471be88e6f915320c818022dc8657dd9beac22a8c3158bd7f4260cc410"),
}
LITE = "models/rife-v4.22_lite_ensembleFalse"
HIGH = "models/rife-v4.26_ensembleFalse"
FILES = {
    "LICENSE": "d37437f9a9276c5b5f966a4a314c8b08128b06d3fa5b7b5716b8db489dc4136a",
    f"{LITE}/flownet.bin": "792da5d62937199886bf8bb781ab8e0eddf663854d57e4a43cd7b32e4e81b29b",
    f"{LITE}/flownet.param": "091119e19a5891a5477de8f90b3c9e979baece5ee57c27d4e4138a6cc2552cc3",
    f"{HIGH}/flownet.bin": "94d58e30b75d7c7609cfa6f3bdad524deddd14f5f75e85c36d2f827ef5c64731",
    f"{HIGH}/flownet.param": "79f16c28903f93f8308f0c4c947f8c7e0c17d99a57b85473e5f298dd578d137b",
}


def fetch(path, url, digest):
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["curl", "-fsSL", "--retry", "3", url, "-o", str(path)], check=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Checksum mismatch for {path}")


def stage_msvc(stage):
    # Use redistributable files from the Windows build runner, never System32.
    vswhere = Path(os.environ["ProgramFiles(x86)"]) / "Microsoft Visual Studio/Installer/vswhere.exe"
    root = subprocess.check_output(
        [vswhere, "-latest", "-products", "*", "-property", "installationPath", "-utf8"],
        encoding="utf-8",
    ).strip()
    redist = Path(root) / "VC/Redist/MSVC"
    x64 = max(redist.glob("14.*/x64"), key=lambda p: tuple(map(int, p.parent.name.split("."))))
    for name in ("msvcp140.dll", "msvcp140_atomic_wait.dll", "vcomp140.dll",
                 "vcruntime140.dll", "vcruntime140_1.dll"):
        source, = x64.glob(f"Microsoft.VC*.*/{name}")
        shutil.copyfile(source, stage / name)


if __name__ == "__main__":
    platform, destination = sys.argv[1:]
    stage = Path(destination)
    plugin, asset, sha = PLUGINS[platform]
    fetch(stage / plugin, f"https://github.com/{REPO}/releases/download/{TAG}/{asset}", sha)
    for name, digest in FILES.items():
        fetch(stage / name, f"https://raw.githubusercontent.com/{REPO}/{TAG}/{name}", digest)
    if platform == "windows":
        stage_msvc(stage)
