#!/usr/bin/env python3
"""Build and verify version-pinned Nexus AI interpolation pack manifest.json."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

PLATFORM_REQUIRED_BACKENDS: dict[str, tuple[str, ...]] = {
    "linux-x86_64": ("vstrt", "vsncnn", "vsov"),
    "windows-x64": ("vstrt", "vsncnn", "vsov", "vsort-dml"),
}
REQUIRED_MODELS = ("rife-v4.22-lite", "rife-v4.26")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def artifact_entry(path: Path, base_url: str) -> dict[str, object]:
    return {
        "filename": path.name,
        "url": f"{base_url.rstrip('/')}/{path.name}",
        "sha256": sha256_file(path),
        "sizeBytes": path.stat().st_size,
    }


def build_manifest(dist_dir: Path, version: str, base_url: str) -> dict[str, object]:
    platforms: dict[str, object] = {}
    for platform_dir in sorted(p for p in dist_dir.iterdir() if p.is_dir()):
        platform = platform_dir.name
        runtime_file = platform_dir / f"vs-runtime-{platform}.tar.gz"
        if not runtime_file.is_file():
            raise FileNotFoundError(f"missing runtime archive: {runtime_file}")

        backends: dict[str, object] = {}
        req_backends = PLATFORM_REQUIRED_BACKENDS.get(platform, ("vstrt", "vsncnn", "vsov"))
        for backend in req_backends:
            bf = platform_dir / f"backend-{backend}-{platform}.tar.gz"
            if not bf.is_file():
                raise FileNotFoundError(f"missing backend archive: {bf}")
            backends[backend] = artifact_entry(bf, base_url)

        models: dict[str, object] = {}
        for model in REQUIRED_MODELS:
            mf = platform_dir / f"models-{model}.tar.gz"
            if not mf.is_file():
                mf = dist_dir / f"models-{model}.tar.gz"
            if not mf.is_file():
                raise FileNotFoundError(f"missing model archive for {model}")
            models[model] = artifact_entry(mf, base_url)

        platforms[platform] = {
            "runtime": artifact_entry(runtime_file, base_url),
            "backends": backends,
            "models": models,
        }

    if not platforms:
        raise ValueError(f"no platform directories found under {dist_dir}")

    return {"version": version, "platforms": platforms}


def verify_manifest(manifest_path: Path, dist_dir: Path) -> None:
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(data.get("version"), str) or not data["version"]:
        raise ValueError("manifest missing version")
    platforms = data.get("platforms")
    if not isinstance(platforms, dict) or not platforms:
        raise ValueError("manifest missing platforms")

    for platform, pdata in platforms.items():
        pdir = dist_dir / platform
        entries = [pdata["runtime"], *pdata["backends"].values(), *pdata["models"].values()]
        for entry in entries:
            fname = entry["filename"]
            candidate = pdir / fname
            if not candidate.is_file():
                candidate = dist_dir / fname
            if not candidate.is_file():
                raise FileNotFoundError(f"manifest artifact not found on disk: {fname}")
            actual_sha = sha256_file(candidate)
            if actual_sha != entry["sha256"]:
                raise ValueError(f"sha256 mismatch for {fname}: {actual_sha} != {entry['sha256']}")
            actual_size = candidate.stat().st_size
            if actual_size != entry["sizeBytes"]:
                raise ValueError(f"size mismatch for {fname}: {actual_size} != {entry['sizeBytes']}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version", default="dev")
    parser.add_argument("--base-url", default="")
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()

    if args.verify:
        verify_manifest(args.output, args.dist_dir)
        print(f"Verified {args.output} cleanly.")
        return 0

    if not args.base_url:
        print("--base-url is required when generating manifest", file=sys.stderr)
        return 2

    manifest = build_manifest(args.dist_dir, args.version, args.base_url)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {args.output} for platforms: {', '.join(manifest['platforms'].keys())}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
