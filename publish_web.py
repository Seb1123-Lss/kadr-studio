"""Publish a prepared Next.js standalone release; keep the previous release usable."""
from pathlib import Path
import os
import re
import shutil
import subprocess
import sys
import tempfile


def copy_tree(source, destination):
    if os.name == "nt":
        command = ["robocopy", str(source), str(destination), "/E", "/COPY:DAT", "/DCOPY:T",
                   "/R:2", "/W:1", "/MT:8", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"]
        result = subprocess.run(command, check=False)
        if result.returncode >= 8:
            raise OSError(f"Nie udało się skopiować wersji produkcyjnej ({result.returncode}).")
    else:
        shutil.copytree(source, destination, dirs_exist_ok=True)


def publish(build, runtime):
    current = build / ".next"
    version = (current / "BUILD_ID").read_text(encoding="utf-8").strip()
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", version):
        raise ValueError("Niepoprawny identyfikator kompilacji.")
    standalone = current / "standalone"
    if not (standalone / "server.js").is_file() or not (current / "static").is_dir():
        raise ValueError("Niekompletna kompilacja Next.js.")
    releases = runtime / "releases"
    releases.mkdir(exist_ok=True, parents=True)
    release = releases / version
    if not release.exists():
        with tempfile.TemporaryDirectory(dir=releases, prefix=".pakiet-") as tmp:
            staged = Path(tmp) / "release"
            copy_tree(standalone, staged)
            copy_tree(current / "static", staged / ".next" / "static")
            if (build / "public").is_dir():
                copy_tree(build / "public", staged / "public")
            staged.rename(release)
    if not (release / "server.js").is_file() or not (release / ".next" / "static").is_dir():
        raise ValueError("Brak gotowego serwera w katalogu wersji.")
    with tempfile.NamedTemporaryFile(dir=runtime, delete=False, mode="w", encoding="utf-8") as tmp:
        tmp.write(version)
    os.replace(tmp.name, runtime / "CURRENT")
    print(release)


if __name__ == "__main__":
    publish(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
