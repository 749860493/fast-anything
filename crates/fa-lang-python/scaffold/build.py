"""Build the native crate and copy it next to the Python package that imports it.

    python native/build.py [--dest DIR] [--debug]

DEST is the package folder (the one with __init__.py) that holds the code using `_fast_native`. When it
is left out, the first package under src/ (or the project root) is used. The result is
`_fast_native.pyd` on Windows and `_fast_native.abi3.so` everywhere else.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

NAME = "_fast_native"
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SKIP = {"native", "tests", "test", "docs", "doc", "examples", "scripts", "build", "dist", "venv", ".venv"}


def find_package():
    for base in (ROOT / "src", ROOT):
        if not base.is_dir():
            continue
        for child in sorted(base.iterdir()):
            if child.is_dir() and child.name not in SKIP and (child / "__init__.py").is_file():
                return child
    return None


def artifact_names():
    if sys.platform.startswith("win"):
        return f"{NAME}.dll", f"{NAME}.pyd"
    if sys.platform == "darwin":
        return f"lib{NAME}.dylib", f"{NAME}.abi3.so"
    return f"lib{NAME}.so", f"{NAME}.abi3.so"


def keep_out_of_git(wanted):
    """Add the built module to the repository's private ignore list (.git/info/exclude), so it never shows
    up in a diff or gets committed. Does nothing outside a git repository."""
    try:
        found = subprocess.run(
            ["git", "rev-parse", "--git-path", "info/exclude"], cwd=ROOT, capture_output=True, text=True, check=True
        )
        path = Path(found.stdout.strip())
        if not path.is_absolute():
            path = ROOT / path
        patterns = [wanted, f"{NAME}.pyd", f"{NAME}.abi3.so"]
        have = path.read_text(encoding="utf-8").splitlines() if path.is_file() else []
        missing = [p for p in dict.fromkeys(patterns) if p not in have]
        if missing:
            path.parent.mkdir(parents=True, exist_ok=True)
            with open(path, "a", encoding="utf-8", newline="\n") as fh:
                if have and have[-1] != "":
                    fh.write("\n")
                fh.write("".join(p + "\n" for p in missing))
    except (OSError, subprocess.SubprocessError):
        pass


def main():
    parser = argparse.ArgumentParser(description="Build the native crate and copy it next to the package.")
    parser.add_argument("--dest", help="package folder that receives the module")
    parser.add_argument("--debug", action="store_true", help="debug build (slow code, fast build)")
    args = parser.parse_args()

    dest = Path(args.dest).resolve() if args.dest else find_package()
    if dest is None or not dest.is_dir():
        print("native/build.py: no package folder found. Pass --dest <folder with __init__.py>.", file=sys.stderr)
        return 2

    manifest = HERE / "Cargo.toml"
    env = dict(os.environ)
    env["PYO3_PYTHON"] = sys.executable  # build against the interpreter that runs this script
    env["PYO3_BUILD_EXTENSION_MODULE"] = "1"
    if sys.platform == "darwin":  # an extension module finds libpython's symbols when it is loaded
        env["RUSTFLAGS"] = (env.get("RUSTFLAGS", "") + " -C link-arg=-undefined -C link-arg=dynamic_lookup").strip()

    profile = [] if args.debug else ["--release"]
    command = ["cargo", "build", "--manifest-path", str(manifest)] + profile
    try:
        status = subprocess.call(command, env=env)
    except FileNotFoundError:
        print("native/build.py: cargo was not found. Install Rust from https://rustup.rs and try again.", file=sys.stderr)
        return 127
    if status != 0:
        print("native/build.py: cargo build failed (see the messages above).", file=sys.stderr)
        return status

    meta = subprocess.run(
        ["cargo", "metadata", "--no-deps", "--format-version", "1", "--manifest-path", str(manifest)],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    target = Path(json.loads(meta.stdout)["target_directory"])
    built, wanted = artifact_names()
    source = target / ("debug" if args.debug else "release") / built
    if not source.is_file():
        print(f"native/build.py: expected {source} after the build, but it is not there.", file=sys.stderr)
        return 1
    final = dest / wanted
    temp = dest / (wanted + ".new")
    shutil.copyfile(source, temp)
    os.replace(temp, final)
    keep_out_of_git(wanted)
    print(f"native/build.py: wrote {final}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
