#!/usr/bin/env python3
import argparse
import io
import json
import re
import sys
import tarfile
from pathlib import Path

try:
    import brotli
except ImportError:
    brotli = None

FILE_RE = re.compile(
    rb'\{filename:"([^"]+)",start:(\d+),end:(\d+)(?:,audio:(\d+))?\}'
)

def read_manifest(js_path: Path):
    data = js_path.read_bytes()
    files = []
    for m in FILE_RE.finditer(data):
        name = m.group(1).decode("utf-8")
        start = int(m.group(2))
        end = int(m.group(3))
        files.append((name, start, end))
    if not files:
        raise RuntimeError("Could not find the Emscripten file manifest in ctr2.js")
    return files

def decode_brotli_or_raw(path: Path, expected_size=None):
    data = path.read_bytes()

    # If it already looks exactly like the unpacked package, keep it raw.
    if expected_size is not None and len(data) == expected_size:
        return data

    if brotli is None:
        raise RuntimeError(
            "This file appears compressed, but Python's 'brotli' module is not installed.\n"
            "Install it with:  python -m pip install brotli"
        )

    try:
        decoded = brotli.decompress(data)
    except brotli.error as exc:
        if expected_size is not None and len(data) >= expected_size:
            return data
        raise RuntimeError(f"Brotli decompression failed for {path}: {exc}") from exc

    if expected_size is not None and len(decoded) != expected_size:
        raise RuntimeError(
            f"Decoded size mismatch: expected {expected_size:,} bytes, "
            f"got {len(decoded):,} bytes"
        )
    return decoded

def safe_output_path(root: Path, virtual_name: str):
    # Emscripten names begin with /assets/...
    rel = virtual_name.lstrip("/")
    out = (root / rel).resolve()
    root_resolved = root.resolve()
    if root_resolved not in out.parents and out != root_resolved:
        raise RuntimeError(f"Unsafe path in manifest: {virtual_name}")
    return out

def extract_main(js_path: Path, data_path: Path, out_dir: Path):
    files = read_manifest(js_path)
    expected_size = files[-1][2]
    blob = decode_brotli_or_raw(data_path, expected_size)

    # Verify the package is laid out continuously.
    prev_end = 0
    for name, start, end in files:
        if start != prev_end:
            raise RuntimeError(
                f"Manifest is not contiguous before {name}: "
                f"expected start {prev_end}, got {start}"
            )
        if end < start or end > len(blob):
            raise RuntimeError(f"Invalid range for {name}: {start}..{end}")
        prev_end = end

    for name, start, end in files:
        out = safe_output_path(out_dir, name)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(blob[start:end])

    print(f"Extracted {len(files)} files from {data_path}")
    print(f"Decoded package size: {len(blob):,} bytes")
    print(f"Output: {out_dir.resolve()}")

def extract_loadassets(loadassets_path: Path, out_dir: Path):
    blob = decode_brotli_or_raw(loadassets_path)

    # The boot loader treats the decoded bytes as a normal tar archive and
    # strips a leading "LoadAssets/" directory from every entry.
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:") as tf:
        members = []
        for member in tf.getmembers():
            name = member.name.replace("\\", "/")
            if name.startswith("LoadAssets/"):
                name = name[len("LoadAssets/"):]
            name = name.lstrip("/")
            if not name:
                continue

            dest = (out_dir / "assets" / name).resolve()
            root = out_dir.resolve()
            if root not in dest.parents and dest != root:
                raise RuntimeError(f"Unsafe tar path: {member.name}")

            member.name = str(Path("assets") / name)
            members.append(member)

        tf.extractall(out_dir, members=members, filter="data")

    print(f"Extracted {len(members)} LoadAssets entries")
    print(f"Output: {out_dir.resolve()}")

def main():
    ap = argparse.ArgumentParser(
        description="Extract Cut the Rope 2 Google Playables Emscripten assets."
    )
    ap.add_argument("ctr2_js", type=Path, help="Downloaded ctr2.js")
    ap.add_argument("ctr2_data_bin", type=Path, help="Downloaded ctr2.data.bin")
    ap.add_argument("-o", "--output", type=Path, default=Path("ctr2_extracted"))
    ap.add_argument(
        "--loadassets",
        type=Path,
        help="Optional loadassets.tar.bin; Brotli-decompress and extract it too",
    )
    args = ap.parse_args()

    args.output.mkdir(parents=True, exist_ok=True)
    extract_main(args.ctr2_js, args.ctr2_data_bin, args.output)

    if args.loadassets:
        extract_loadassets(args.loadassets, args.output)

if __name__ == "__main__":
    main()
