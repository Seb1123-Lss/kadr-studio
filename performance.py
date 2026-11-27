"""Low-VRAM character animation: local ONNX inference and Polish Piper synthesis."""
import contextlib
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import wave

import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps
from prepare_performance_models import model_dir


FPS = 12
MAX_SECONDS = 30
VOICE = "D:/AI/voices/piper/pl_PL-mc_speech-medium/pl_PL-mc_speech-medium.onnx"
POSE = "pose_estimation_mediapipe_2023mar.onnx"
FACE = "face_detection_yunet_2023mar.onnx"
LIPS = "edtalk_256.onnx"


def speak(text, output_path):
    """Write a complete mono PCM WAV. Suitable for narration and for avatar input."""
    from piper import PiperVoice
    from piper.config import SynthesisConfig
    model = Path(os.environ.get("KADR_POLISH_VOICE", VOICE))
    if not model.is_file() or not Path(str(model) + ".json").is_file():
        raise ValueError("Brakuje modelu polskiego głosu Piper. Ustaw KADR_POLISH_VOICE na plik ONNX.")
    if not isinstance(text, str) or not 1 <= len(text.strip()) <= 1200:
        raise ValueError("Wpisz od 1 do 1200 znaków tekstu lektora.")
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    voice = PiperVoice.load(model, use_cuda=False)
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        wav = Path(tmp) / "glos.wav"
        with wave.open(str(wav), "wb") as stream:
            voice.synthesize_wav(text.strip(), stream, syn_config=SynthesisConfig(volume=.9))
        with wave.open(str(wav), "rb") as check:
            if not check.getnframes():
                raise ValueError("Syntezator zwrócił pustą ścieżkę.")
        os.replace(wav, out)
    return "Piper PL · " + model.stem


def _session(name):
    import onnxruntime as ort
    path = model_dir() / name
    if not path.is_file():
        raise ValueError(f"Brakuje modelu {name}. Uruchom prepare_performance_models.py.")
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    opts.enable_cpu_mem_arena = False
    return ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])


def _read_image(path):
    with Image.open(path) as original:
        if original.width * original.height > 32_000_000:
            raise ValueError("Zdjęcie przekracza 32 megapiksele.")
        img = ImageOps.exif_transpose(original).convert("RGB")
    img.thumbnail((640, 640), Image.Resampling.LANCZOS)
    if min(img.size) < 32:
        raise ValueError("Zdjęcie jest zbyt małe do rozpoznania postaci.")
    return img.crop((0, 0, img.width & ~1, img.height & ~1))


def _square(img, size):
    scale = size / max(img.size)
    w, h = [max(1, round(n * scale)) for n in img.size]
    dx, dy = (size - w) // 2, (size - h) // 2
    result = Image.new("RGB", (size, size))
    result.paste(img.resize((w, h), Image.Resampling.BILINEAR), (dx, dy))
    return np.asarray(result), scale, np.array([dx, dy])


def _face_points(img):
    detector = _session(FACE)
    size = detector.get_inputs()[0].shape[-1]
    size = size if isinstance(size, int) else 640
    pixels, scale, pad = _square(img, size)
    tensor = pixels[:, :, ::-1].transpose(2, 0, 1)[None].astype(np.float32)
    names = [o.name for o in detector.get_outputs()]
    outputs = dict(zip(names, detector.run(names, {detector.get_inputs()[0].name: tensor})))
    best = None
    for stride in (8, 16, 32):
        cls = outputs[f"cls_{stride}"].ravel()
        obj = outputs[f"obj_{stride}"].ravel()
        scores = np.sqrt(cls.clip(0, 1) * obj.clip(0, 1))
        index = int(scores.argmax())
        if scores[index] < .70 or (best and scores[index] < best[0]):
            continue
        gx, gy = index % (size // stride), index // (size // stride)
        offsets = outputs[f"kps_{stride}"].reshape(-1, 5, 2)[index]
        points = ((offsets + [gx, gy]) * stride - pad) / scale
        best = float(scores[index]), points
    if best is None:
        raise ValueError("Nie wykryto twarzy. Wybierz jasny portret jednej osoby zwróconej przodem.")
    return best[1]


def _alignment(points):
    # Similarity transform from the photograph into FFHQ-aligned, 256 px portrait space.
    template = 256 * np.array([[.377, .469], [.623, .469], [.501, .613],
                               [.393, .725], [.612, .725]])
    system = []
    for x, y in points:
        system.extend(((x, -y, 1, 0), (y, x, 0, 1)))
    a, b, x, y = np.linalg.lstsq(system, template.ravel(), rcond=None)[0]
    return np.array([[a, -b, x], [b, a, y], [0, 0, 1]])


def _mel(samples):
    # EDTalk training uses a 16 kHz, 80-band Slaney mel spectrogram, n_fft=800 / hop=200.
    audio = samples.astype(np.float32) / 32768
    audio[1:] -= .97 * audio[:-1].copy()
    padded = np.pad(audio, (400, 400), mode="edge")
    frames = np.lib.stride_tricks.sliding_window_view(padded, 800)[::200]
    spectrum = abs(np.fft.rfft(frames * np.hanning(801)[:-1], axis=1)).T
    step = 200 / 3
    logstep = math.log(6.4) / 27
    edges = np.linspace(55 / step, 15 + math.log(7600 / 1000) / logstep, 82)
    hz = np.where(edges < 15, step * edges, 1000 * np.exp((edges - 15) * logstep))
    freq = np.linspace(0, 8000, 401)
    up = (freq - hz[:-2, None]) / (hz[1:-1] - hz[:-2])[:, None]
    down = (hz[2:, None] - freq) / (hz[2:] - hz[1:-1])[:, None]
    basis = np.maximum(0, np.minimum(up, down)) * (2 / (hz[2:] - hz[:-2]))[:, None]
    db = 20 * np.log10(np.maximum(1e-5, basis @ spectrum)) - 20
    return np.clip((db + 100) * .08 - 4, -4, 4).astype(np.float32)


def _audio_samples(source):
    result = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-loglevel", "error",
                             "-nostdin", "-protocol_whitelist", "file,pipe", "-i", str(source), "-map", "0:a:0", "-t", str(MAX_SECONDS + 1),
                             "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"],
                            capture_output=True, timeout=90)
    if result.returncode or len(result.stdout) < 320:
        raise ValueError("Nie udało się odczytać ścieżki audio.")
    samples = np.frombuffer(result.stdout, dtype="<i2")
    if len(samples) > MAX_SECONDS * 16000:
        raise ValueError(f"Tryb CPU obsługuje maksymalnie {MAX_SECONDS} s na ujęcie. Skróć nagranie lub tekst.")
    return samples


@contextlib.contextmanager
def _frames(path, size, audio=None):
    args = [imageio_ffmpeg.get_ffmpeg_exe(), "-v", "error", "-nostdin", "-y", "-f", "rawvideo",
            "-pix_fmt", "rgb24", "-s", f"{size[0]}x{size[1]}", "-r", str(FPS), "-i", "pipe:0"]
    if audio:
        args.extend(["-protocol_whitelist", "file,pipe", "-i", str(audio), "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac"])
    args.extend(["-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-crf", "17",
                 "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)])
    proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        yield lambda img: proc.stdin.write(img.tobytes())
        proc.stdin.close()
        if proc.wait(timeout=90) or not path.is_file() or path.stat().st_size == 0:
            raise RuntimeError("Błąd kodowania filmu: " + proc.stderr.read().decode(errors="replace")[-300:])
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        with contextlib.suppress(BrokenPipeError, OSError):
            proc.stdin.close()
        proc.stderr.close()


def _avatar(img, audio, temp, progress):
    progress(12, "Rozpoznaję punkty twarzy")
    samples = _audio_samples(audio)
    mel = np.pad(_mel(samples), ((0, 0), (0, 16)), mode="edge")
    matrix = _alignment(_face_points(img))
    inv = np.linalg.inv(matrix)
    aligned = img.transform((256, 256), Image.Transform.AFFINE, inv[:2].ravel(),
                            Image.Resampling.BILINEAR)
    target = np.asarray(aligned).transpose(2, 0, 1)[None].astype(np.float32) / 255
    mouth = Image.new("L", (256, 256))
    ImageDraw.Draw(mouth).ellipse((66, 150, 190, 230), fill=255)
    mask = mouth.filter(ImageFilter.GaussianBlur(8)).transform(
        img.size, Image.Transform.AFFINE, matrix[:2].ravel(), Image.Resampling.BILINEAR)
    progress(18, "Wczytuję EDTalk na CPU")
    session = _session(LIPS)
    count = math.ceil(len(samples) * FPS / 16000)
    with _frames(temp, img.size, audio) as write:
        for i in range(count):
            start = max(0, round(i * 80 / FPS) - 2)
            block = mel[:, start:start + 16][None, None].copy()
            predictions = session.run(None, {"source": block, "target": target,
                                              "weight": np.array([1.], np.float32)})
            color = np.clip(predictions[0][0].transpose(1, 2, 0) * 255, 0, 255).astype(np.uint8)
            patch = Image.fromarray(color).transform(img.size, Image.Transform.AFFINE,
                                                    matrix[:2].ravel(), Image.Resampling.BICUBIC)
            write(Image.composite(patch, img, mask))
            if i % 3 == 0:
                progress(20 + int(75 * (i+1) / count), f"Animuję usta: {i+1}/{count}")
    return count


def _pose(session, img, with_mask=False):
    square, scale, pad = _square(img, 256)
    tensor = square[None].astype(np.float32) / 255
    outputs = session.run(None, {session.get_inputs()[0].name: tensor})
    score = next(float(v.ravel()[0]) for v in outputs if v.size == 1)
    if score < .5:
        return None
    raw = next(v.reshape(39, 5) for v in outputs if v.size == 195)[:33]
    points = (raw[:, :2] - pad) / scale
    confidence = 1 / (1 + np.exp(-np.clip(raw[:, 3:].min(axis=1), -20, 20)))
    if np.mean(confidence[[11, 12, 23, 24]]) < .50:
        return None
    if with_mask:
        logits = next(v.squeeze() for v in outputs if v.size == 256 * 256)
        alpha = np.rint(255 / (1 + np.exp(-np.clip(logits, -15, 15)))).astype(np.uint8)
        width, height = np.rint(np.array(img.size)*scale).astype(int)
        crop = (int(pad[0]), int(pad[1]), int(pad[0]+width), int(pad[1]+height))
        mask = Image.fromarray(alpha).crop(crop).resize(img.size, Image.Resampling.BILINEAR)
        return (points, confidence), mask
    return points, confidence


# Anchors follow source bone lengths. A joint turning in the driver turns the corresponding source bone.
CHAINS = [(11, 13), (13, 15), (12, 14), (14, 16),
          (23, 25), (25, 27), (27, 31), (24, 26), (26, 28), (28, 32)]
ANCHORS = [0, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 31, 32]


def _retarget(source, initial, current, source_size):
    src, sc = source
    first, ac = initial
    now, bc = current
    hips = [23, 24]
    torso = lambda pts: np.linalg.norm(pts[[11, 12]].mean(0) - pts[hips].mean(0))
    ratio = torso(src) / max(4., torso(first))
    shift = np.clip((now[hips].mean(0) - first[hips].mean(0)) * ratio,
                    -np.asarray(source_size) * .09, np.asarray(source_size) * .09)
    pivot = src[hips].mean(0)
    initial_axis = first[[11, 12]].mean(0) - first[hips].mean(0)
    current_axis = now[[11, 12]].mean(0) - now[hips].mean(0)
    cross = initial_axis[0] * current_axis[1] - initial_axis[1] * current_axis[0]
    tilt = np.clip(math.atan2(cross, initial_axis @ current_axis), -.75, .75)
    c, s = math.cos(tilt), math.sin(tilt)
    torso_rotation = np.array([[c, -s], [s, c]])
    dest = (src - pivot) @ torso_rotation.T + pivot + shift
    for parent, child in CHAINS:
        before, after = first[child] - first[parent], now[child] - now[parent]
        rotation = math.atan2(after[1], after[0]) - math.atan2(before[1], before[0])
        rotation = math.atan2(math.sin(rotation), math.cos(rotation))
        reliability = min(sc[parent], sc[child], ac[parent], ac[child], bc[parent], bc[child])
        theta = np.clip(rotation, -1.2, 1.2) * .78 * np.clip((reliability - .12) / .55, 0, 1)
        c, s = math.cos(theta), math.sin(theta)
        dest[child] = dest[parent] + np.array([[c, -s], [s, c]]) @ (src[child] - src[parent])
    visible = [i for i in ANCHORS if sc[i] >= .5 and
               np.all(src[i] >= 0) and np.all(src[i] < source_size)]
    if visible:
        span = dest[visible]
        margin = 4
        dest += np.maximum(0, margin-span.min(0)) - np.maximum(0, span.max(0)-source_size+margin)
    return dest


def _rig_points(pose):
    neck = pose[[11, 12]].mean(0)
    hip = pose[[23, 24]].mean(0)
    head = pose[[0, 7, 8]].mean(0)
    return np.vstack([pose, neck, hip, head])


def _background(photo, mask):
    # Reconstruct pixels behind the source figure, interpolating existing background along each row.
    # Flat and distant backgrounds work best. Inpainted scenery stays fixed for the entire shot.
    canvas = np.array(photo)
    hidden = np.array(mask.filter(ImageFilter.MaxFilter(7))) > 18
    xs = np.arange(photo.width)
    for i, row in enumerate(hidden):
        known = ~row
        if not row.any() or not known.any():
            continue
        for channel in range(3):
            canvas[i, row, channel] = np.interp(xs[row], xs[known], canvas[i, known, channel])
    return Image.fromarray(canvas)


class _Cutout:
    """Warp the segmented actor continuously using a grid of inverse bone transforms."""

    def __init__(self, image, mask, pose, confidence):
        self.image = image
        self.background = _background(image, mask)
        self.actor = image.convert("RGBA")
        self.actor.putalpha(mask)
        self.rest = _rig_points(pose)
        bones = [(24, 26, .86), (26, 28, .70), (28, 32, .65),
                 (12, 14, .74), (14, 16, .66), (34, 33, 1.10), (33, 35, .95),
                 (23, 25, .86), (25, 27, .70), (27, 31, .65),
                 (11, 13, .74), (13, 15, .66)]
        conf = np.r_[confidence, 1., 1., 1.]
        self.bones = [(a, b, r) for a, b, r in bones if min(conf[a], conf[b]) >= .22]
        xs = np.r_[np.arange(0, image.width, 10), image.width]
        ys = np.r_[np.arange(0, image.height, 10), image.height]
        self.grid = np.stack(np.meshgrid(xs, ys), axis=-1).astype(np.float32)
        self.boxes = [(int(x0),int(y0),int(x1),int(y1))
                      for y0,y1 in zip(ys,ys[1:]) for x0,x1 in zip(xs,xs[1:])]

    def frame(self, destination):
        target = _rig_points(destination)
        if np.max(np.abs(target-self.rest)) < .1:
            return self.image
        coords = np.zeros_like(self.grid)
        total = np.zeros(self.grid.shape[:2], dtype=np.float32)
        torso = np.linalg.norm(self.rest[33] - self.rest[34])
        for a, b, radius in self.bones:
            old = self.rest[b] - self.rest[a]
            new = target[b] - target[a]
            length2 = max(1., new@new)
            delta = self.grid - target[a]
            t = np.clip(np.sum(delta*new, axis=2)/length2, 0., 1.)
            distance2 = np.sum((delta - t[...,None]*new)**2, axis=2)
            # Inverse-distance skinning smoothly joins neighboring limb transforms.
            weight = 1. / (distance2/(radius*radius) + max(3., .055*torso)**2)**2
            angle = math.atan2(old[1],old[0]) - math.atan2(new[1],new[0])
            c, z = math.cos(angle), math.sin(angle)
            rotation = np.array([[c,-z],[z,c]],dtype=np.float32)
            mapped = (delta @ rotation.T) * np.clip(np.linalg.norm(old)/math.sqrt(length2),.75,1.35) + self.rest[a]
            coords += weight[...,None]*mapped
            total += weight
        coords /= np.maximum(total[...,None], np.finfo(np.float32).tiny)
        quads = np.concatenate((coords[:-1,:-1],coords[1:,:-1],coords[1:,1:],coords[:-1,1:]),axis=2)
        mesh = list(zip(self.boxes,quads.reshape(-1,8).tolist()))
        actor = self.actor.transform(self.image.size,Image.Transform.MESH,mesh,Image.Resampling.BICUBIC)
        result = self.background.copy()
        result.paste(actor,(0,0),actor.getchannel("A"))
        return result


@contextlib.contextmanager
def _motion_input(video):
    source = [imageio_ffmpeg.get_ffmpeg_exe(), "-hide_banner", "-nostdin",
              "-protocol_whitelist", "file,pipe", "-i", str(video)]
    probe = subprocess.run([*source, "-an", "-sn", "-dn", "-frames:v", "0", "-f", "null", "-"],
                           stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    if probe.returncode:
        raise ValueError("Nie udało się otworzyć filmu źródłowego.")
    clock = re.search(rb"(?m)^\s*Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", probe.stderr)
    duration = 3600*int(clock[1]) + 60*int(clock[2]) + float(clock[3]) if clock else 0
    if duration > MAX_SECONDS + .01:
        raise ValueError(f"Film źródłowy może trwać do {MAX_SECONDS} s.")
    side = 384
    filters = (f"fps={FPS},scale={side}:{side}:force_original_aspect_ratio=decrease,"
               f"pad={side}:{side}:(ow-iw)/2:(oh-ih)/2")
    args = [*source, "-v", "error", "-an", "-sn", "-dn", "-vf", filters,
            "-pix_fmt", "rgb24", "-threads", "1", "-f", "rawvideo", "pipe:1"]
    frame_size = side*side*3
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        def read():
            while frame := proc.stdout.read(frame_size):
                if len(frame) != frame_size:
                    raise ValueError("Odczytano niepełną klatkę filmu źródłowego.")
                yield frame
            if proc.wait(timeout=30):
                raise ValueError("Nie udało się odczytać filmu źródłowego.")
        try:
            yield duration, read()
        finally:
            if proc.poll() is None:
                proc.kill()


def _motion(img, video, temp, progress, strength=.72):
    engine = _session(POSE)
    detected = _pose(engine, img, with_mask=True)
    if detected is None:
        raise ValueError("Model nie rozpoznał sylwetki. Wybierz obraz z jedną wyraźną postacią pośrodku kadru.")
    source, mask = detected
    puppet = _Cutout(img, mask, *source)
    with _motion_input(video) as (duration, reader):
        count = seen = 0
        first = previous = None
        with _frames(temp, img.size) as write:
            for data in reader:
                count += 1
                if count > MAX_SECONDS * FPS:
                    raise ValueError(f"Film źródłowy może trwać do {MAX_SECONDS} s.")
                observation = _pose(engine, Image.frombytes("RGB", (384, 384), data))
                if observation is not None:
                    seen += 1
                    if first is None:
                        first = observation
                    target = _retarget(source, first, observation, img.size)
                    target = source[0] + strength*(target-source[0])
                    previous = target if previous is None else .2*previous + .8*target
                write(img if previous is None else puppet.frame(previous))
                if count % 3 == 1:
                    progress(10 + min(84, int(84*count/max(1, duration * FPS))), f"Przenoszę pozę: klatka {count}")
            if count < 2 or seen < max(2, count * .5):
                raise ValueError("Za mało czytelnego ruchu osoby w nagraniu. Wybierz pojedynczą, widoczną postać.")
    return count, seen


def run(op, p, files, out, progress):
    if op not in {"motion", "avatar"}:
        raise ValueError("Nieznany tryb animacji.")
    if not files.get("image"):
        raise ValueError("Dodaj obraz postaci.")
    stage = Path(out)
    stage.mkdir(parents=True, exist_ok=True)
    photo = _read_image(files["image"])
    result = stage / ("awatar.mp4" if op == "avatar" else "ruch-postaci.mp4")
    with tempfile.TemporaryDirectory(dir=stage) as directory:
        temp = Path(directory)
        movie = temp / "render.mp4"
        if op == "motion":
            if not files.get("video"):
                raise ValueError("Dodaj film z ruchem jednej osoby.")
            strength = float(p.get("motion_strength", .72))
            if not math.isfinite(strength) or not .05 <= strength <= 1:
                raise ValueError("Siła ruchu musi wynosić od 0,05 do 1.")
            count, tracked = _motion(photo, files["video"], movie, progress, strength)
            label = "MediaPipe BlazePose · deformacja postaci 2D · CPU"
            extra = {"tracked_frames": tracked}
        else:
            audio = files.get("audio")
            label = "EDTalk 256 · YuNet · CPU"
            if not audio:
                progress(4, "Syntezuję polski głos")
                audio = temp / "glos.wav"
                label += " + " + speak(p.get("text") or p.get("prompt", ""), audio)
            count = _avatar(photo, audio, movie, progress)
            extra = {}
        os.replace(movie, result)
    progress(98, "Zapisano film")
    return {"files": [str(result.resolve())], "engine": label, "frames": count, "fps": FPS, **extra}
