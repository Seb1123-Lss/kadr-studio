"""Pobranie jawnie wybranych, bezpłatnych wag SDXS i przygotowanie CPU o małym zużyciu RAM."""
import argparse
import hashlib
import mmap
import os
from pathlib import Path
import shutil
import sys
import tempfile
import urllib.request

MODEL_PATH = Path(os.environ.get("KADR_SDXS_DIR", "D:/KadrStudio/models/sdxs"))
SDXS = "kmpartner/sdxs-dreamshaper-onnx/resolve/2762e7a55dc5a6a5a4301fd93ed853231607d1fa/"
TAESD = "PhonemePanda/sdxs-onnx/resolve/84a7475e5e7612eeb227fad31a179389ff450698/"
ARTIFACTS = (
    ("text_encoder.onnx", SDXS + "text_encoder/model.onnx", 492588311, "a0c5cde3e969d55b7dfdb011780ca4ea7d20e551b3390eab633926146a080a60"),
    ("unet.onnx", SDXS + "unet/model.onnx", 1263403164, "bf11affd8fcd9ea83d1411177323e8ded69bdf92d878c3b0eab1f76b65bbc338"),
    ("encoder.onnx", TAESD + "encoder.onnx", 4910330, "4011a679cf43935132cf8e8e910df43a480bbcbcab13e56242b2cc93fdc21314"),
    ("decoder.onnx", TAESD + "decoder.onnx", 4912239, "62b51e794862c892e02c2b6b8a75690a0b9a165f9d4b2b73430fd5e264bfbb68"),
    ("vocab.json", SDXS + "tokenizer/vocab.json", 1059962, "e089ad92ba36837a0d31433e555c8f45fe601ab5c221d4f607ded32d9f7a4349"),
    ("merges.txt", SDXS + "tokenizer/merges.txt", 524619, "9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a"),
    ("u2netp.onnx", "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx", 4574861, "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8"),
)

def get_varint(data, pos):
    value = shift = 0
    while True:
        byte = data[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, pos
        shift += 7

def varint(value):
    out = bytearray()
    while value >= 128:
        out.append(128 | (value & 127))
        value >>= 7
    out.append(value)
    return out

def field(number, value):
    return varint((number << 3) | 2) + varint(len(value)) + value

def fields(data, start, end):
    while start < end:
        tag, val = get_varint(data, start)
        wire = tag & 7
        if wire == 2:
            size, val = get_varint(data, val)
            stop = val + size
        elif wire == 0:
            _, stop = get_varint(data, val)
        elif wire in (1, 5):
            stop = val + (8 if wire == 1 else 4)
        else:
            raise ValueError("Nieobsługiwany typ pola ONNX.")
        if stop > end:
            raise ValueError("Niepełny plik ONNX.")
        yield tag >> 3, start, val, stop
        start = stop

def external_tensor(data, tensor_start, tensor_end, filename):
    result = bytearray()
    for number, start, val, end in fields(data, tensor_start, tensor_end):
        if number != 9 or end - val < 4096:
            result.extend(data[start:end])
            continue
        for key, value in (("location", filename), ("offset", str(val)), ("length", str(end-val))):
            result.extend(field(13, field(1, key.encode()) + field(2, value.encode())))
        result.extend(b'\x70\x01')  # TensorProto.data_location = EXTERNAL
    return result

def externalize(path):
    """Point to raw tensors inside the original graph so ORT can map weights from disk."""
    dest = path.with_suffix(".external.onnx")
    if dest.exists() and dest.stat().st_mtime >= path.stat().st_mtime:
        return
    with path.open("rb") as src, mmap.mmap(src.fileno(), 0, access=mmap.ACCESS_READ) as data:
        result = bytearray()
        for number, start, val, end in fields(data, 0, len(data)):
            if number != 7:
                result.extend(data[start:end])
                continue
            graph = bytearray()
            for part, a, b, c in fields(data, val, end):
                if part == 5:
                    graph.extend(field(5, external_tensor(data, b, c, path.name)))
                else:
                    graph.extend(data[a:c])
            result.extend(field(7, graph))
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
        tmp.write(result)
    os.replace(tmp.name, dest)

def verified(path, size, sha):
    if not path.is_file() or path.stat().st_size != size:
        return False
    if sha is None:
        return True
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest() == sha

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--download", action="store_true", help="Pobierz brakujące wagi, około 1,77 GB na dysku D. Koszt API 0 zł.")
    args = parser.parse_args()
    MODEL_PATH.mkdir(parents=True, exist_ok=True)
    for name, remote, size, sha in ARTIFACTS:
        dest = MODEL_PATH / name
        if not verified(dest, size, sha):
            if not args.download:
                sys.exit(f"Brak poprawnego pliku {dest}. Aby pobrać wagi, użyj --download.")
            if shutil.disk_usage(MODEL_PATH).free < size + 40000000:
                sys.exit("Za mało wolnego miejsca na wagi modelu.")
            print("Pobieram", name, flush=True)
            with tempfile.NamedTemporaryFile(dir=MODEL_PATH, delete=False) as tmp:
                try:
                    with urllib.request.urlopen(remote if remote.startswith("https://") else "https://huggingface.co/" + remote, timeout=90) as src:
                        shutil.copyfileobj(src, tmp, 1 << 20)
                except BaseException:
                    tmp.close()
                    Path(tmp.name).unlink(missing_ok=True)
                    raise
            temporary = Path(tmp.name)
            try:
                if not verified(temporary, size, sha):
                    raise ValueError("Weryfikacja wag nie powiodła się: " + name)
                os.replace(temporary, dest)
            finally:
                temporary.unlink(missing_ok=True)
        if name in ("text_encoder.onnx", "unet.onnx"):
            externalize(dest)
    print("Gotowy lokalny model:", MODEL_PATH)

if __name__ == "__main__":
    main()
