"""Publish a prepared Next.js standalone release; keep the previous release usable."""
from contextlib import contextmanager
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
                   "/R:2", "/W:1", "/FFT", "/MT:8", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"]
        result = subprocess.run(command, check=False)
        if result.returncode >= 8:
            raise OSError(f"Nie udało się skopiować wersji produkcyjnej ({result.returncode}).")
    else:
        shutil.copytree(source, destination, dirs_exist_ok=True)


@contextmanager
def publication_lock(runtime):
    path = runtime / ".publish-lock"
    with path.open("a+b") as lock:
        if not path.stat().st_size:
            lock.write(b"1")
            lock.flush()
        lock.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise RuntimeError("Inna publikacja studia już trwa.") from exc
        yield


def valid_release(release, version):
    build_id = release / ".next" / "BUILD_ID"
    return ((release / "server.js").is_file()
            and (release / ".next" / "static").is_dir()
            and build_id.is_file()
            and build_id.read_text(encoding="utf-8").strip() == version)


def mark_ready(release, version):
    if not valid_release(release, version):
        raise ValueError("Niekompletny serwer lub zasoby w katalogu wersji.")
    (release / ".complete").write_text(version, encoding="utf-8")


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
    with publication_lock(runtime):
        # CURRENT is the only launch pointer. Preparing this unique version in
        # place avoids a directory rename while Windows is reading the files.
        marker = release / ".complete"
        ready = (marker.is_file() and marker.read_text(encoding="utf-8") == version
                 and valid_release(release, version))
        if not ready:
            release.mkdir(exist_ok=True)
            copy_tree(standalone, release)
            copy_tree(current / "static", release / ".next" / "static")
            if (build / "public").is_dir():
                copy_tree(build / "public", release / "public")
            mark_ready(release, version)
        with tempfile.NamedTemporaryFile(dir=runtime, delete=False, mode="w", encoding="utf-8") as tmp:
            tmp.write(version)
        os.replace(tmp.name, runtime / "CURRENT")
    print(release)


if __name__ == "__main__":
    publish(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())
