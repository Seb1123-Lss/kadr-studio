"""Fetch the optional CPU motion/portrait weights. Never called by the server."""
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
import urllib.request


def model_dir():
    return Path(os.environ.get("KADR_PERFORMANCE_MODELS", "D:/KadrStudio/models/performance"))


MODELS = {
    "edtalk_256.onnx": (
        "https://github.com/facefusion/facefusion-assets/releases/download/models-3.3.0/edtalk_256.onnx",
        270681365, "c4dd933458814f280b9b4b94a6d6bd73a103ce8db9a531542831327c0a14d43e"),
    "pose_estimation_mediapipe_2023mar.onnx": (
        "https://huggingface.co/opencv/pose_estimation_mediapipe/resolve/main/pose_estimation_mediapipe_2023mar.onnx",
        5557238, "9d89c599319a18fb7d2e28451a883476164543182bafca5f09eb2cf767ed2f3f"),
    "face_detection_yunet_2023mar.onnx": (
        "https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx",
        232589, "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"),
}


def fetch():
    destination = model_dir()
    destination.mkdir(parents=True, exist_ok=True)
    if not os.access(destination, os.W_OK) or shutil.disk_usage(destination).free < sum(v[1] for v in MODELS.values()):
        raise SystemExit("Sprawdź uprawnienia i wolne 277 MB w katalogu modeli.")
    for name, (url, size, digest) in MODELS.items():
        target = destination / name
        if target.is_file():
            with target.open("rb") as reader:
                if hashlib.file_digest(reader, "sha256").hexdigest() == digest:
                    continue
            raise RuntimeError(f"Plik {target} ma inną sumę SHA-256. Sprawdź go przed zastąpieniem.")
        request = urllib.request.Request(url, headers={"User-Agent": "KadrStudio/1.0"})
        print(f"Pobieranie {name} ({size:,} B), opłata za API 0 zł", flush=True)
        with tempfile.TemporaryDirectory(dir=destination) as temp:
            partial = Path(temp) / name
            with urllib.request.urlopen(request, timeout=120) as response, partial.open("wb") as output:
                shutil.copyfileobj(response, output)
            with partial.open("rb") as reader:
                if partial.stat().st_size != size or hashlib.file_digest(reader, "sha256").hexdigest() != digest:
                    raise RuntimeError("Pobrany plik nie przeszedł weryfikacji SHA-256.")
            os.replace(partial, target)
        print(target, flush=True)


if __name__ == "__main__":
    fetch()
