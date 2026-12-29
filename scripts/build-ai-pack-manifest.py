#!/usr/bin/env python3
"""Build and verify version-pinned Nexus AI interpolation pack manifest.json."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

PLATFORM_REQUIRED_BACKENDS: dict[str, tuple[str, ...]] = {
    "linux-x86_64": ("vstrt", "vsncnn", "vsov"),
    "windows-x64": ("vstrt", "vsncnn", "vsov", "vsort-dml"),
}
REQUIRED_MODELS = ("rife-v4.22-lite", "rife-v4.26")


def _load_ed25519_private_key(spec: str):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import load_pem_private_key

    if spec.startswith("env:"):
        env_name = spec[4:].strip()
        raw = os.environ.get(env_name, "").strip()
        if not raw:
            raise ValueError(f"environment variable {env_name} is empty")
    else:
        raw = Path(spec).read_text(encoding="utf-8").strip()

    if "BEGIN" in raw:
        key = load_pem_private_key(raw.encode("utf-8"), password=None)
        if not isinstance(key, Ed25519PrivateKey):
            raise ValueError("private key is not Ed25519")
        return key

    seed = bytes.fromhex(raw)
    if len(seed) != 32:
        raise ValueError(f"Ed25519 hex private key seed must be 32 bytes, got {len(seed)}")
    return Ed25519PrivateKey.from_private_bytes(seed)


def _load_ed25519_public_key(spec: str):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    from cryptography.hazmat.primitives.serialization import load_pem_public_key

    raw = spec.strip()
    if Path(raw).is_file():
        raw = Path(raw).read_text(encoding="utf-8").strip()

    if "BEGIN" in raw:
        key = load_pem_public_key(raw.encode("utf-8"))
        if not isinstance(key, Ed25519PublicKey):
            raise ValueError("public key is not Ed25519")
        return key

    pub_bytes = bytes.fromhex(raw)
    if len(pub_bytes) != 32:
        raise ValueError(f"Ed25519 hex public key must be 32 bytes, got {len(pub_bytes)}")
    return Ed25519PublicKey.from_public_bytes(pub_bytes)


def sign_manifest(manifest_path: Path, key_spec: str) -> Path:
    key = _load_ed25519_private_key(key_spec)
    sig = key.sign(manifest_path.read_bytes())
    sig_path = manifest_path.with_suffix(manifest_path.suffix + ".sig")
    sig_path.write_text(sig.hex() + "\n", encoding="utf-8")
    return sig_path


def verify_manifest_signature(manifest_path: Path, pub_spec: str) -> None:
    sig_path = manifest_path.with_suffix(manifest_path.suffix + ".sig")
    if not sig_path.is_file():
        raise FileNotFoundError(f"missing signature file: {sig_path}")
    sig_bytes = bytes.fromhex(sig_path.read_text(encoding="utf-8").strip())
    if len(sig_bytes) != 64:
        raise ValueError(f"invalid Ed25519 signature length: {len(sig_bytes)}")
    pub = _load_ed25519_public_key(pub_spec)
    pub.verify(sig_bytes, manifest_path.read_bytes())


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


def build_manifest_from_meta(meta_dir: Path, version: str, base_url: str) -> dict[str, object]:
    """Assemble manifest.json from lightweight per-job *.meta.json files without downloading archives."""
    platforms: dict[str, dict[str, object]] = {}
    shared_models: dict[str, dict[str, object]] = {}

    meta_files = sorted(meta_dir.rglob("*.meta.json"))
    if not meta_files:
        raise ValueError(f"no *.meta.json files found under {meta_dir}")

    for mf in meta_files:
        payload = json.loads(mf.read_text(encoding="utf-8"))
        items = payload if isinstance(payload, list) else [payload]
        for item in items:
            kind = item["kind"]
            entry = {
                "filename": item["filename"],
                "url": f"{base_url.rstrip('/')}/{item['filename']}",
                "sha256": item["sha256"],
                "sizeBytes": int(item["sizeBytes"]),
            }
            if kind == "model":
                shared_models[item["name"]] = entry
            else:
                plat = item["platform"]
                pdata = platforms.setdefault(plat, {"runtime": None, "backends": {}, "models": {}})
                if kind == "runtime":
                    pdata["runtime"] = entry
                elif kind == "backend":
                    pdata["backends"][item["name"]] = entry  # type: ignore[index]
                else:
                    raise ValueError(f"unknown artifact kind: {kind}")

    if not platforms:
        raise ValueError(f"no platform entries found in {meta_dir}")

    for plat, pdata in platforms.items():
        if pdata["runtime"] is None:
            raise FileNotFoundError(f"missing runtime metadata for platform {plat}")
        req_backends = PLATFORM_REQUIRED_BACKENDS.get(plat, ("vstrt", "vsncnn", "vsov"))
        for b in req_backends:
            if b not in pdata["backends"]:  # type: ignore[operator]
                raise FileNotFoundError(f"missing backend metadata {b} for platform {plat}")
        for m in REQUIRED_MODELS:
            if m not in shared_models:
                raise FileNotFoundError(f"missing model metadata for {m}")
            pdata["models"][m] = shared_models[m]  # type: ignore[index]

    return {"version": version, "platforms": platforms}


def verify_manifest_structure(manifest_path: Path) -> None:
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(data.get("version"), str) or not data["version"]:
        raise ValueError("manifest missing version")
    platforms = data.get("platforms")
    if not isinstance(platforms, dict) or not platforms:
        raise ValueError("manifest missing platforms")
    for plat, pdata in platforms.items():
        entries = [pdata["runtime"], *pdata["backends"].values(), *pdata["models"].values()]
        for entry in entries:
            sha = entry.get("sha256", "")
            if not isinstance(sha, str) or len(sha) != 64:
                raise ValueError(f"invalid sha256 in {plat}/{entry.get('filename')}")
            if not isinstance(entry.get("sizeBytes"), int) or entry["sizeBytes"] <= 0:
                raise ValueError(f"invalid sizeBytes in {plat}/{entry.get('filename')}")
            if not isinstance(entry.get("url"), str) or not entry["url"].startswith("https://"):
                raise ValueError(f"invalid url in {plat}/{entry.get('filename')}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist-dir", type=Path, default=None)
    parser.add_argument("--meta-dir", type=Path, default=None)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version", default="dev")
    parser.add_argument("--base-url", default="")
    parser.add_argument("--verify", action="store_true")
    parser.add_argument(
        "--sign-key",
        default="",
        help="Ed25519 private key path (PEM or 32-byte hex) or env:VAR_NAME to emit manifest.json.sig",
    )
    parser.add_argument(
        "--verify-pub",
        default="",
        help="Ed25519 public key (32-byte hex or PEM path) to verify manifest.json.sig during --verify",
    )
    parser.add_argument(
        "--print-pub",
        action="store_true",
        help="Print the 32-byte hex public key derived from --sign-key and exit",
    )
    args = parser.parse_args()

    if args.print_pub:
        if not args.sign_key:
            print("--sign-key is required with --print-pub", file=sys.stderr)
            return 2
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

        key = _load_ed25519_private_key(args.sign_key)
        pub_bytes = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        print(pub_bytes.hex())
        return 0

    if args.verify:
        if args.dist_dir is not None:
            verify_manifest(args.output, args.dist_dir)
        else:
            verify_manifest_structure(args.output)
        if args.verify_pub:
            verify_manifest_signature(args.output, args.verify_pub)
        print(f"Verified {args.output} cleanly.")
        return 0

    if not args.base_url:
        print("--base-url is required when generating manifest", file=sys.stderr)
        return 2

    if args.meta_dir is not None:
        manifest = build_manifest_from_meta(args.meta_dir, args.version, args.base_url)
    elif args.dist_dir is not None:
        manifest = build_manifest(args.dist_dir, args.version, args.base_url)
    else:
        print("Either --dist-dir or --meta-dir is required", file=sys.stderr)
        return 2

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    if args.sign_key:
        sig_path = sign_manifest(args.output, args.sign_key)
        print(f"Signed manifest -> {sig_path}")
    print(f"Wrote {args.output} for platforms: {', '.join(manifest['platforms'].keys())}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
