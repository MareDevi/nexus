"""Build the Windows installer and portable NSH update from one directory."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile


def configure(version, public_key, repo):
    config = Path("nsh.json")
    project = json.loads(config.read_bytes())
    project["version"] = version
    project["updater"] = {"github": repo, "publicKey": public_key.strip()}
    config.write_text(json.dumps(project, indent=2), encoding="utf-8")


def archive(app, output, version):
    for name in ("Nexus.exe", "libmpv-2.dll", "nsh/app.json"):
        if not (app / name).is_file():
            raise SystemExit(f"Missing Windows runtime file: {name}")
    info = json.loads((app / "nsh/app.json").read_bytes())
    if info["version"] != version or info["id"] != "moe.maredevi.nexus":
        raise SystemExit("Wrong packaged app identity or version")
    shutil.copy("LICENSE", app)
    shutil.copy("assets/shaders/THIRD_PARTY_LICENSES.md", app)
    inventory = app / "nexus-portable.json"
    inventory.touch()
    names = sorted(p.relative_to(app).as_posix() for p in app.rglob("*"))
    inventory.write_text(json.dumps(names), encoding="utf-8")
    output.mkdir(parents=True, exist_ok=True)
    path = output / f"Nexus-{version}-windows-x86_64.zip"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as package:
        for name in names:
            package.write(app / name, "Nexus/" + name)
    return path


def installer(out, archive_path, scratch):
    # Recompile NSH's script after adding libmpv, license notices and inventory.
    # Keep Inno's uninstall log outside the directory swapped by NSH.
    script = out / "Nexus.iss"
    source = script.read_text(encoding="utf-8-sig")
    if source.count("[Setup]") != 1 or "UninstallFilesDir=" in source:
        raise SystemExit("Unexpected NSH installer layout")
    source = source.replace("[Setup]", "[Setup]\n" + r"UninstallFilesDir={localappdata}\Programs\Nexus-Uninstall")
    script.write_text(source, encoding="utf-8-sig")
    setup = archive_path.with_name(archive_path.stem + "-Setup.exe")
    subprocess.run([os.environ["ISCC"], "/Q", f"/O{setup.parent.resolve()}",
                    f"/F{setup.stem}", script], check=True)

    # Exercise the actual installer only on an isolated GitHub Windows runner.
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    uninstall = Path(os.environ["LOCALAPPDATA"]) / "Programs/Nexus-Uninstall"
    flags = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]
    with tempfile.TemporaryDirectory(dir=scratch) as tmp:
        app = Path(tmp) / "Nexus"
        if uninstall.exists():
            raise SystemExit("Expected a clean installer test environment")
        subprocess.run([setup.resolve(), *flags, f"/DIR={app}"], check=True, timeout=180)
        uninstaller, = uninstall.glob("unins*.exe")
        with zipfile.ZipFile(archive_path) as package:
            installed = {p.relative_to(app).as_posix() for p in app.rglob("*")}
            if installed != set(json.loads(package.read("Nexus/nexus-portable.json"))):
                raise SystemExit("Installed inventory differs from update archive")
            for name in installed:
                path = app / name
                if path.is_file() and path.read_bytes() != package.read("Nexus/" + name):
                    raise SystemExit(f"Installer content mismatch: {name}")
        subprocess.run([uninstaller, *flags], check=True, timeout=180)
        if (app / "Nexus.exe").exists() or (app / "libmpv-2.dll").exists():
            raise SystemExit("Uninstall left application files behind")
        print("Verified installer, update archive parity and uninstall")


def sign(path, version, key, repo):
    base = f"https://github.com/{repo}/releases/download/v{version}"
    notes = key.parent / "notes.md"
    notes.write_text(f"Nexus {version}\nhttps://github.com/{repo}/releases/tag/v{version}", encoding="utf-8")
    # NSH also verifies the resulting signature with the packaged public key.
    subprocess.run(["nsh", "update-manifest", path, "--base-url", base, "--key", key,
                    "--notes", notes, "--out", path.parent], check=True)
    manifest = json.loads((path.parent / "latest.json").read_bytes())
    if manifest["version"] != version or manifest["platforms"] != {
        "windows-x86_64": {"url": f"{base}/{path.name}", "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                           "size": path.stat().st_size}
    } or not (path.parent / "latest.json.sig").stat().st_size:
        raise SystemExit("Invalid signed Windows release")


def main():
    version = os.environ["APP_VERSION"]
    repo = os.environ["GITHUB_REPOSITORY"]
    publish = os.environ["PUBLISH"] == "true"
    scratch = Path(os.environ["RUNNER_TEMP"])
    if sys.argv[1] == "build":
        if publish:
            public = os.environ["UPDATE_PUBLIC_KEY"]
            if not public.strip():
                raise SystemExit("Configure NSH_UPDATE_PUBLIC_KEY before publishing")
        else:
            subprocess.run(["nsh", "keygen", scratch / "dry-run"], check=True, capture_output=True)
            public = (scratch / "dry-run.pub").read_text()
        # Only the ephemeral Windows checkout gets an updater configuration.
        configure(version, public, repo)
        out = Path("dist/windows")
        subprocess.run(["nsh", "package", "--target", "windows", "--out", out], check=True)
        exe, = out.rglob("Nexus.exe")
        embedded = json.loads((exe.parent / "nsh/assets/nsh-updater.json").read_bytes())
        if (embedded["version"], embedded["github"], embedded["publicKey"]) != (version, repo, public.strip()):
            raise SystemExit("Packaged updater configuration mismatch")
        shutil.copy(Path(os.environ["LIBMPV_DIR"]) / "libmpv-2.dll", exe.parent)
        path = archive(exe.parent, Path("dist/windows-release"), version)
        installer(out, path, scratch)
    elif sys.argv[1] == "sign":
        path, = Path("dist/windows-release").glob("*.zip")
        with tempfile.TemporaryDirectory(dir=scratch) as tmp:
            key = Path(tmp) / "update.secret"
            if publish:
                secret = os.environ.pop("UPDATE_SECRET_KEY")
                if not secret.strip():
                    raise SystemExit("Configure NSH_UPDATE_SECRET_KEY before publishing")
                key.write_text(secret.strip(), encoding="utf-8")
            else:
                (scratch / "dry-run.secret").replace(key)
            sign(path, version, key, repo)
    else:
        raise SystemExit("Expected build or sign")


if __name__ == "__main__":
    main()
