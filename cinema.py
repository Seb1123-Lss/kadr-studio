"""Short-form production on a single workstation. Times are measured in frames."""
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import textwrap
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import imageio_ffmpeg
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

from neural_video import CAMERA_PROMPTS

FPS = 24
CAMERAS = tuple(CAMERA_PROMPTS)
ENGINES = ('camera', 'rife', 'ltx', 'wan')
NAMES = {'static': 'Statycznie', 'zoom_in': 'Najazd', 'zoom_out': 'Odjazd', 'pan_left': 'Panorama w lewo', 'pan_right': 'Panorama w prawo'}


def _int(value, lo, hi, name):
    try:
        num = int(value)
        if float(value) != num or not lo <= num <= hi:
            raise ValueError()
    except (TypeError, ValueError, OverflowError):
        raise ValueError(f'{name} wymaga liczby całkowitej od {lo} do {hi}.') from None
    return num


def _sizes(params):
    w = _int(params.get('width', 640), 128, 1920, 'Szerokość')
    h = _int(params.get('height', 360), 128, 1920, 'Wysokość')
    if w % 2 or h % 2 or w * h > 1920 * 1080:
        raise ValueError('Eksport H.264 wymaga parzystych boków i maksymalnie 1920 × 1080 pikseli.')
    return w, h


def _ff(*args):
    command = [imageio_ffmpeg.get_ffmpeg_exe(), '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', *map(str, args)]
    run = subprocess.run(command, capture_output=True, timeout=900)
    if run.returncode:
        raise RuntimeError('FFmpeg: ' + run.stderr.decode('utf-8', errors='replace')[-1200:])


def _write_json(path, obj):
    Path(path).write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding='utf-8')


def _read_image(path):
    with Image.open(path) as source:
        return ImageOps.exif_transpose(source).convert('RGB')


def _fit(frame, size):
    return ImageOps.fit(frame, size, method=Image.Resampling.LANCZOS)


def _compose(frame,size,framing):
    if framing=='cover' or abs(math.log((frame.width/frame.height)/(size[0]/size[1]))) < .08:
        return _fit(frame,size)
    # A single reference can feed square, vertical and wide productions. Keep
    # the whole product visible in the requested format by extending its edges.
    fg = ImageOps.contain(frame,size,Image.Resampling.LANCZOS)
    x,y = (size[0]-fg.width)//2,(size[1]-fg.height)//2
    pads=((y,size[1]-fg.height-y),(x,size[0]-fg.width-x),(0,0))
    bg=Image.fromarray(np.pad(np.asarray(fg),pads,mode='edge')).filter(ImageFilter.GaussianBlur(max(4,min(size)/24)))
    edge = max(2,min(fg.size)//22)
    if y:
        ramp=np.minimum(np.arange(fg.height)+1,np.arange(fg.height,0,-1))[:,None]
    else:
        ramp=np.minimum(np.arange(fg.width)+1,np.arange(fg.width,0,-1))[None,:]
    alpha=np.broadcast_to(np.uint8(np.clip(ramp/edge,0,1)*255),(fg.height,fg.width)).copy()
    bg.paste(fg,(x,y),Image.fromarray(alpha))
    return bg


def _write_mp4(frames, output, size, expected):
    staged = Path(output).with_suffix('.writing.mp4')
    stream = imageio_ffmpeg.write_frames(str(staged), size, fps=FPS, quality=None, codec='libx264',
            pix_fmt_out='yuv420p', macro_block_size=1, output_params=['-threads', '2', '-crf', '18', '-movflags', '+faststart'])
    stream.send(None)
    try:
        try:
            for frame in frames:
                stream.send(frame.tobytes())
        finally:
            stream.close()
        count, _ = imageio_ffmpeg.count_frames_and_secs(str(staged))
        if count != expected:
            raise RuntimeError(f'Koder zapisał {count} z {expected} klatek.')
        os.replace(staged, output)
    finally:
        staged.unlink(missing_ok=True)


def _camera_frames(start, end, size, count, camera):
    # Reflected boundary pixels continue exactly across the original frame.
    # A pull-back must not expose the discontinuous edge of a pasted rectangle.
    width, height = size
    def pad(pic):
        picture = _fit(pic, size)
        pads=((height//2,height-height//2),(width//2,width-width//2),(0,0))
        return Image.fromarray(np.pad(np.asarray(picture),pads,mode='reflect'))
    first = pad(start)
    final = pad(end) if end is not None else None
    for i in range(count):
        t = i / max(1, count - 1)
        smooth = t * t * (3 - 2 * t)
        travel = math.sin(math.pi * t) if final else smooth
        zoom = {'zoom_in': 1 + .20 * travel, 'zoom_out': 1 - .13 * travel}.get(camera, 1)
        shift = {'pan_left': -.10, 'pan_right': .10}.get(camera, 0) * width * travel
        dx, dy = width / (2 * zoom), height / (2 * zoom)
        rect = (width + shift - dx, height - dy, width + shift + dx, height + dy)
        frame = first.transform(size, Image.Transform.EXTENT, rect, Image.Resampling.BICUBIC)
        if final:
            incoming = final.transform(size, Image.Transform.EXTENT, rect, Image.Resampling.BICUBIC)
            frame = Image.blend(frame, incoming, smooth)
        yield frame


def _neural_frames(paths, first, last, size, count):
    # Hold each real motion sample at the export cadence. Explicit anchors
    # are conformed to the requested framing at the two boundaries.
    cached, previous = None, -1
    for i in range(count):
        idx = round(i * (len(paths) - 1) / max(1, count - 1))
        if idx != previous:
            cached = _fit(_read_image(paths[idx]), size)
            previous = idx
        if i == 0 and first:
            yield _fit(_read_image(first), size)
        elif i == count - 1 and last:
            yield _fit(_read_image(last), size)
        else:
            yield cached


def _rife_frames(first, last, size, count, camera, progress):
    import onnxruntime as ort
    from neural_video import rife_path
    if not rife_path().is_file():
        raise ValueError('Brakuje RIFE 4.9. Przygotuj bezpłatny model poleceniem python neural_video.py --prepare-rife.')
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    opts.enable_cpu_mem_arena = False
    session = ort.InferenceSession(str(rife_path()), opts, providers=['CPUExecutionProvider'])
    # Low-VRAM profile uses eight distinct learned motion samples per second.
    # Presentation frames between these samples interpolate at export cadence.
    w, h = size
    scale = min(1, 320 / max(size))
    sw, sh = max(32, round(w*scale)), max(32, round(h*scale))
    ref0, ref1 = [_fit(_read_image(path), size) for path in (first, last)]
    def as_tensor(im):
        pixels = np.asarray(im.resize((sw, sh), Image.Resampling.LANCZOS), dtype=np.float32) / 255
        pad = np.pad(pixels, ((0, -sh % 32), (0, -sw % 32), (0, 0)), mode='edge')
        return np.ascontiguousarray(pad.transpose(2, 0, 1)[None])
    tensors = {'img0':as_tensor(ref0), 'img1':as_tensor(ref1)}
    total = max(2, round((count - 1)*8/FPS))
    def sample(idx):
        if idx == 0:
            return ref0
        if idx >= total:
            return ref1
        tensors['timestep'] = np.array([idx / total], dtype=np.float32)
        predicted = session.run(None, tensors)[0][0, :, :sh, :sw].transpose(1, 2, 0)
        img = Image.fromarray((np.clip(predicted, 0, 1)*255 + .5).astype(np.uint8))
        return img.resize(size, Image.Resampling.LANCZOS)
    prev = ref0
    following = sample(1)
    index = 0
    for i in range(count):
        t = i / max(1, count-1)
        phase = t * total
        next_index = min(total - 1, int(phase))
        if next_index != index:
            prev, following = following, sample(next_index+1)
            index = next_index
            progress(int(65 + 32 * t), 'Synteza ruchu między klatkami · RIFE na CPU')
        img = Image.blend(prev, following, phase-index)
        # A slight optical move between locked endpoints preserves both guides.
        arc = math.sin(math.pi*t)
        if camera != 'static' and 0 < i < count-1:
            if camera == 'zoom_out':
                # Scale down over a blurred, full-bleed surround.
                frame = img.filter(ImageFilter.GaussianBlur(max(3,w/60)))
                w2, h2 = round(w*(1-.10*arc)), round(h*(1-.10*arc))
                frame.paste(img.resize((w2,h2), Image.Resampling.BICUBIC), ((w-w2)//2,(h-h2)//2))
                img = frame
            else:
                z = 1 + .12 * arc
                dw, dh = w/(2*z), h/(2*z)
                shift = (w/2-dw)*({'pan_left':-1,'pan_right':1}.get(camera,0))*(2*t-1)
                box=(w/2+shift-dw, h/2-dh, w/2+shift+dw, h/2+dh)
                img = img.transform(size, Image.Transform.EXTENT, box, Image.Resampling.BICUBIC)
        yield img


def _range_progress(progress, start, end):
    return lambda pct, msg: progress(round(start + (end - start) * max(0, min(100, pct)) / 100), msg)


def _gen_image(op, prompt, seed, params, sources, dest, progress):
    import images_engine
    dest.mkdir(parents=True, exist_ok=True)
    opts = {'prompt': prompt[:4000], 'seed': seed, 'backend': params.get('image_backend') or params.get('backend') or 'cpu',
            'strength': params.get('strength', .84 if op == 'inpaint' else .55)}
    result = images_engine.run(op, opts, sources, dest, progress)
    image = next((Path(p) for p in result['files'] if Path(p).suffix.lower() in ('.jpg', '.png', '.webp', '.jpeg')), None)
    if image is None or not image.is_file():
        raise RuntimeError('Silnik obrazu nie zapisał kadru.')
    return image, result['engine']


def _protect_endpoint(first, last, output):
    """Retain source detail if a one-step synthesized end frame has collapsed."""
    original = _read_image(first)
    candidate = _fit(_read_image(last), original.size)
    def detail(im):
        gray=np.asarray(im.convert('L').resize((192,192),Image.Resampling.LANCZOS),dtype=np.float32)
        return float(np.abs(np.diff(gray,axis=0)).mean()+np.abs(np.diff(gray,axis=1)).mean())
    ratio = detail(candidate) / max(.01,detail(original))
    if ratio >= .58:
        return last, False
    # A prompt-driven variation may fail on a one-step model. Keep the source
    # structure when that happens and report the adjustment with the result.
    strength = min(.34,max(.12,ratio*.48))
    corrected = Image.blend(original,candidate,strength)
    corrected.save(output)
    return output, True


def _video(p, files, out, progress):
    engine = p.get('video_engine', 'camera')
    camera = p.get('camera', 'zoom_in')
    if engine not in ENGINES or camera not in CAMERAS:
        raise ValueError('Nieznany silnik wideo lub ruch kamery.')
    size = _sizes(p)
    secs = _int(p.get('seconds', 3), 1, 30, 'Długość ujęcia')
    seed = _int(p.get('seed', 42), 0, 2**32 - 1, 'Ziarno')
    first, last = files.get('image'), files.get('last')
    prompt = str(p.get('prompt') or '').strip()
    if not prompt and not first:
        raise ValueError('Podaj opis ujęcia lub pierwszą klatkę.')
    target = out / 'film.mp4'
    endpoint_protection = False
    if engine == 'camera':
        label = 'Animacja kamery i przejście między kadrami · CPU'
        if not first:
            first, image_engine = _gen_image('txt2img', prompt, seed, p, {}, out / 'assets',
                                             _range_progress(progress, 0, 75))
            label = image_engine + ' → animacja kamery CPU'
        frames = _camera_frames(_read_image(first), _read_image(last) if last else None, size, secs * FPS, camera)
    elif engine == 'rife':
        if secs > 12:
            raise ValueError('Profil RIFE dopuszcza do 12 sekund na ujęcie.')
        labels = []
        if not first:
            first, name = _gen_image('txt2img', prompt, seed, p, {}, out / 'start', _range_progress(progress, 0, 30))
            labels.append(name)
        if not last:
            if not prompt:
                raise ValueError('Dodaj końcowy kadr lub opisz chwilę kończącą ujęcie.')
            # An unprovided endpoint is a small reference-guided variation.
            # The numerical control remains available on a direct render.
            guide_params = dict(p)
            guide_params.setdefault('strength',.40)
            last, name = _gen_image('img2img', prompt, (seed + 1) % 2**32, guide_params, {'image': str(first)},
                                    out / 'end', _range_progress(progress, 30, 62))
            last, endpoint_protection = _protect_endpoint(first,last,out/'end'/'kadr-zachowany.png')
            if not labels:
                labels.append(name)
        frames = _rife_frames(first, last, size, secs*FPS, camera, progress)
        label = ' → '.join([*labels, 'RIFE 4.9 · synteza między klatkami · CPU'])
    else:
        from neural_video import generate
        paths = generate(engine, *size, secs, prompt, seed, first, last, camera, out / 'neural', progress)
        frames = _neural_frames(paths, first, last, size, secs * FPS)
        label = ('LTX-Video 2B' if engine == 'ltx' else 'Wan 2.2 TI2V 5B') + ' · 8 próbek ruchu/s → 24 kl./s'
    progress(64 if engine == 'rife' else 92, 'Kodowanie H.264')
    _write_mp4(frames, target, size, secs * FPS)
    if files.get('audio'):
        muxed = out / 'mux.mp4'
        _ff('-i', target, '-i', files['audio'], '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
            '-af', 'apad', '-t', secs, '-c:a', 'aac', '-movflags', '+faststart', muxed)
        os.replace(muxed, target)
    return {'files': [str(target)], 'engine': label, 'endpoint_detail_protected': endpoint_protection}


def _plan(p, files):
    if files.get('plan'):
        path = Path(files['plan'])
        if path.stat().st_size > 512_000:
            raise ValueError('Plan przekracza 512 kB.')
        plan = json.loads(path.read_text(encoding='utf-8-sig'))
    elif p.get('plan') is not None:
        plan = p['plan']
        if isinstance(plan, str):
            plan = json.loads(plan)
    else:
        brief = (p.get('prompt') or '').strip()
        if not brief:
            raise ValueError('Podaj brief lub wczytaj plan ujęć.')
        n = _int(p.get('scenes', 3), 1, 8, 'Liczba ujęć')
        beats = [x.strip() for x in re.split(r'\n+|(?<=[.!?])\s+', brief) if x.strip()]
        shots = []
        for i in range(n):
            beg, end = i * len(beats) // n, (i + 1) * len(beats) // n
            line = ' '.join(beats[beg:end])
            shot_type = ('Plan ogólny', 'Półzbliżenie', 'Detal')[i % 3]
            shots.append({'prompt': f'{shot_type}. {line or brief}', 'narration': line,
                          'source': 'generate', 'camera': ('zoom_in', 'pan_left', 'zoom_out')[i % 3],
                          'seconds': p.get('seconds', 3)})
        plan = dict(version=1, title=brief[:120], master_prompt=brief, planner='Lokalny podział briefu na ujęcia',
                    width=p.get('width', 640), height=p.get('height', 360), shots=shots)
    if not isinstance(plan, dict) or not isinstance(plan.get('shots'), list) or not 1 <= len(plan['shots']) <= 8:
        raise ValueError('Plan wymaga listy od 1 do 8 ujęć w polu shots.')
    plan = dict(plan)
    if not re.fullmatch(r'[a-f0-9]{64}', str(plan.get('master_key', ''))):
        plan.pop('master_key', None)
    plan['width'], plan['height'] = _sizes(plan)
    plan.update(version=1, fps=FPS)
    plan['title'] = str(plan.get('title', 'Projekt'))[:200]
    plan['master_prompt'] = str(plan.get('master_prompt') or plan['title'])[:4000]
    rows = []
    for i, entry in enumerate(plan['shots'], 1):
        if not isinstance(entry, dict):
            raise ValueError(f'Ujęcie {i} ma niepoprawny format.')
        row = dict(entry)
        for key in ('asset_key','base_asset_key','source_key','clip_key','asset_recipe','mask_input_hash','foreground_key'):
            if key in row and not re.fullmatch(r'[a-f0-9]{64}',str(row[key])):
                row.pop(key)
        prompt = row.get('prompt')
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 4000:
            raise ValueError(f'Ujęcie {i} wymaga opisu do 4000 znaków.')
        row.setdefault('camera', 'zoom_in')
        row.setdefault('source', 'generate')
        row.setdefault('video_engine', p.get('video_engine') or 'camera')
        row.setdefault('framing',plan.get('framing','contain'))
        if row['framing'] not in ('contain','cover'):
            raise ValueError(f'Ujęcie {i} wymaga kadrowania contain lub cover.')
        if row['camera'] not in CAMERAS or row['source'] not in ('image', 'last', 'generate') or row['video_engine'] not in ENGINES:
            raise ValueError(f'Ujęcie {i} ma nieznane źródło, ruch lub silnik.')
        row['seconds'] = _int(row.get('seconds', 3), 1, 30, f'Długość ujęcia {i}')
        row['narration'] = str(row.get('narration') or '').strip()
        row['revision'] = str(row.get('revision') or '').strip()[:2000]
        rows.append(row)
    plan['shots'] = rows
    return plan


def _hash(values):
    return hashlib.sha256(json.dumps(values, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def _file_hash(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _background_mask(image, dest):
    """Locate an existing local salient-object model. White pixels can be repainted."""
    from PIL import ImageFilter
    model = Path(os.environ.get('KADR_MASK_MODEL') or Path(os.environ.get('KADR_SDXS_DIR','D:/KadrStudio/models/sdxs'))/'u2netp.onnx')
    if not model.exists() and not os.environ.get('KADR_MASK_MODEL'):
        model = Path('D:/LumaForge/.comfy/models/u2netp.onnx')
    if not model.is_file() or _file_hash(model) != '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8':
        return None
    import onnxruntime as ort
    opt = ort.SessionOptions()
    opt.intra_op_num_threads = 2
    opt.inter_op_num_threads = 1
    opt.enable_cpu_mem_arena = False
    session = ort.InferenceSession(str(model), opt, providers=['CPUExecutionProvider'])
    src = _read_image(image)
    x = np.asarray(src.resize((320,320), Image.Resampling.LANCZOS), dtype=np.float32) / 255
    x = (x - np.array([.485,.456,.406],np.float32)) / np.array([.229,.224,.225],np.float32)
    score = session.run([session.get_outputs()[0].name], {session.get_inputs()[0].name:np.ascontiguousarray(x.transpose(2,0,1)[None])})[0].squeeze()
    if score.ndim != 2 or float(score.max()-score.min()) < .1:
        return None
    subject = (score - score.min()) / (score.max()-score.min())
    fraction = float(np.mean(subject > .5))
    if not .01 < fraction < .98:
        return None
    # Preserve high-confidence subject pixels and feather only the outer edge.
    mask = Image.fromarray(np.uint8(np.clip((.62-subject)/.35,0,1)*255)).resize(src.size, Image.Resampling.LANCZOS)
    mask = mask.filter(ImageFilter.GaussianBlur(.6))
    mask.save(dest)
    return dest


class ShotCache:
    def __init__(self, out, params):
        self.out = out
        data = Path(os.environ.get('KADR_DATA') or out.parent)
        self.store = data / 'shot-cache'
        self.store.mkdir(parents=True, exist_ok=True)
        self.params = params
        self.seed = _int(params.get('seed', 42), 0, 2**32 - 1, 'Ziarno')
        self.profile = (params.get('image_backend') or params.get('backend') or 'cpu', params.get('strength', .55))

    def asset(self, key, suffix, build):
        target = self.store / (key + suffix)
        if target.is_file() and target.stat().st_size:
            return target, True
        with tempfile.TemporaryDirectory(dir=self.store) as tmp:
            result = build(Path(tmp))
            staged = Path(tmp) / ('ready' + suffix)
            shutil.copyfile(result, staged)
            os.replace(staged, target)
        return target, False

    def master(self, plan, files, progress):
        if files.get('image'):
            return Path(files['image']), 'Plik referencyjny'
        master = plan.get('master_key', '')
        if isinstance(master, str) and re.fullmatch(r'[a-f0-9]{64}', master):
            saved = self.store / (master + '.png')
            if saved.is_file():
                return saved, 'Zapisana referencja projektu'
        if files.get('last') and all(row['source']=='last' for row in plan['shots']):
            return Path(files['last']), 'Plik ostatniej klatki'
        key = _hash(['master-v2', self.profile, self.seed, plan['master_prompt']])
        def build(tmp):
            return _gen_image('txt2img', plan['master_prompt'], self.seed, self.params, {}, tmp, progress)[0]
        path, hit = self.asset(key, '.png', build)
        plan['master_key'] = key
        return path, 'Wspólny kadr z generatora' + (' · z pamięci' if hit else '')

    def still(self, i, row, master, master_hash, files, progress):
        if row['source'] == 'last':
            if files.get('last'):
                uploaded = Path(files['last'])
                last_key = _hash(['last-reference', _file_hash(uploaded)])
                master, _ = self.asset(last_key, '.png', lambda tmp: _save_as_png(uploaded, tmp))
                row['source_key'] = last_key
            elif re.fullmatch(r'[a-f0-9]{64}', str(row.get('source_key', ''))):
                master = self.store / (row['source_key'] + '.png')
            else:
                raise ValueError(f'Ujęcie {i+1} wymaga pliku ostatniej klatki.')
            if not master.is_file():
                raise ValueError(f'Dodaj ponownie ostatnią klatkę ujęcia {i+1}.')
            master_hash = _file_hash(master)
        old_key = str(row.get('asset_key', ''))
        old = self.store/(old_key + '.png') if re.fullmatch(r'[a-f0-9]{64}',old_key) else None
        selected = self.params.get('shot_index')
        new_mask = files.get('mask') if row['revision'] and (selected is None or int(selected) == i+1) else None
        repaint_background = bool(re.search(r'\btł(?:o|a|em)\b|\bbackground\b', row['revision'], re.I))
        stored_manual = row.get('rendered_revision') == row['revision'] and bool(row.get('mask_input_hash'))
        auto_background = repaint_background and not new_mask and not stored_manual
        guided = row['source']=='generate' or bool(row['revision'])
        method_version = 'background-matte-v3' if auto_background else 'guided-sdxs-t999-v2' if guided and self.profile[0]=='cpu' else 'shot-v5'
        recipe = _hash([method_version, self.profile, (self.seed+i+1)%2**32, master_hash, row['source'],
                       row['prompt'], row['revision']])
        if old and old.is_file() and row.get('asset_recipe') == recipe and (
                not new_mask or _file_hash(new_mask) == row.get('mask_input_hash')):
            row['asset_reused'] = True
            return old
        # When reopening a completed plan, unrelated revised shots retain their
        # stored masks even if the current job also uploads a new mask.
        mask = new_mask
        if new_mask:
            mask_hash = _file_hash(new_mask)
            mask,_ = self.asset(mask_hash,'.mask',lambda _tmp: new_mask)
        elif stored_manual:
            mask_hash = row['mask_input_hash']
            mask = self.store / (mask_hash+'.mask')
            if not mask.is_file():
                raise ValueError(f'Dodaj ponownie maskę ujęcia {i+1}, aby przeliczyć tę wersję.')
        previous_key = (row.get('base_asset_key') if row.get('rendered_revision') == row['revision'] else None) or old_key
        base = self.store / (str(previous_key) + '.png') if re.fullmatch(r'[a-f0-9]{64}', str(previous_key)) else None
        if row['revision'] and mask and (not base or not base.is_file()):
            raise ValueError(f'Maska ujęcia {i+1} wymaga poprzedniego podglądu w lokalnej pamięci projektu.')
        reference = base if row['revision'] and base is not None and base.is_file() else master
        if auto_background and str(row.get('mask_mode','')).startswith('Nowe tło z dyfuzji'):
            foreground_key=row.get('foreground_key') or row.get('base_asset_key')
            clean=self.store/(foreground_key+'.png') if foreground_key else None
            reference=clean if clean and clean.is_file() else master
        if row['revision'] and reference == base:
            row['base_asset_key'] = previous_key
        if auto_background:
            foreground_key=_hash(['foreground-plate',_file_hash(reference)])
            self.asset(foreground_key,'.png',lambda tmp:_save_as_png(reference,tmp))
            row['foreground_key']=foreground_key
        mask_hash = _file_hash(mask) if mask else ''
        asset_inputs=[recipe,row.get('base_asset_key') if row['revision'] else '',mask_hash]
        if auto_background:
            asset_inputs.append(row['foreground_key'])
        key=_hash(asset_inputs)
        def build(tmp):
            if row['source'] in ('image', 'last') and not row['revision']:
                target = tmp / 'source.png'
                _read_image(master).save(target)
                return target
            sources = {'image': str(reference)}
            target_mask = mask
            if repaint_background and not target_mask:
                target_mask = _background_mask(reference, tmp/'background.png')
            if target_mask:
                sources['mask'] = str(target_mask)
            row['mask_mode'] = 'Plik użytkownika' if mask else 'Automatyczna maska U²-Netp' if target_mask else 'Cały kadr'
            prompt = row['prompt']
            if row['revision']:
                prompt = row['revision'] + '. ' + prompt
                if repaint_background and target_mask:
                    # The original subject is pixel-locked by the mask, so the
                    # diffusion prompt can focus on the replacement environment.
                    target = re.split(r'\s+(?:na|to)\s+', row['revision'], flags=re.I)[-1].strip(' .')
                    prompt = 'Fotograficzne tło: ' + target + '. ' + target
                    if auto_background:
                        # The old paint should not condition a completely new
                        # environment. Generate its clean plate independently and
                        # place the preserved source subject above that plate.
                        plate, _ = _gen_image('txt2img',prompt,(self.seed+i+1)%2**32,
                                              self.params,{},tmp/'plate',progress)
                        foreground = _read_image(reference)
                        with Image.open(target_mask) as matte:
                            composite = Image.composite(_fit(_read_image(plate),foreground.size),foreground,matte.convert('L'))
                        dest = tmp/'scene.png'
                        composite.save(dest)
                        row['mask_mode'] = 'Nowe tło z dyfuzji i maska obiektu U²-Netp'
                        return dest
            return _gen_image('inpaint' if target_mask else 'img2img', prompt, (self.seed + i + 1) % 2**32,
                              self.params, sources, tmp, progress)[0]
        path, hit = self.asset(key, '.png', build)
        row.update(asset_key=key, asset_recipe=recipe, asset_reused=hit, mask_input_hash=mask_hash,
                   rendered_revision=row['revision'])
        row['image_engine'] = ('Plik źródłowy' if row['source'] in ('image', 'last') and not row['revision']
                               else 'Stable Diffusion 1.5 · ComfyUI' if self.profile[0] == 'comfy' else 'SDXS-512-DreamShaper · ONNX CPU')
        return path

    def clip(self, i, row, still, size, progress):
        key = _hash(['clip-v4', row['asset_key'], size, FPS, row['camera'], row['seconds'], row['video_engine'], row['framing']])
        def build(tmp):
            local = dict(prompt=row['prompt'], camera=row['camera'], seconds=row['seconds'], video_engine=row['video_engine'],
                         width=size[0], height=size[1], seed=(self.seed + i) % 2**32)
            framed=tmp/'start.png'
            _compose(_read_image(still),size,row['framing']).save(framed)
            return Path(_video(local, {'image': str(framed)}, tmp, progress)['files'][0])
        clip, hit = self.asset(key, '.mp4', build)
        row['clip_key'], row['clip_reused'] = key, hit
        return clip


def _font(size):
    for value in ('segoeui.ttf', 'DejaVuSans.ttf'):
        try:
            return ImageFont.truetype(value, size=size)
        except OSError:
            continue
    return ImageFont.load_default()


def _storyboard(plan, images, out):
    n = len(plan['shots'])
    cols = min(n, 3)
    tilew, tileh = 288, 274
    board = Image.new('RGB', (cols * tilew, math.ceil(n / cols) * tileh), '#17222a')
    draw = ImageDraw.Draw(board)
    for i, row in enumerate(plan['shots']):
        x, y = (i % cols) * tilew, (i // cols) * tileh
        if images[i]:
            im = _compose(_read_image(images[i]),(plan['width'],plan['height']),row.get('framing','contain'))
            preview = ImageOps.contain(im, (tilew - 16, 162), Image.Resampling.LANCZOS)
            board.paste(preview, (x + (tilew - preview.width) // 2, y + 8 + (162-preview.height)//2))
        else:
            draw.rectangle((x+8, y+8, x+tilew-8, y+170), fill='#24343d')
            draw.text((x+18, y+72), 'Opis ujęcia', font=_font(18), fill='#b2c6c2')
        draw.text((x+8, y+178), f'{i+1:02d}   {row["seconds"]} s   {NAMES[row["camera"]]}', font=_font(15), fill='#7ee3ba')
        lines = textwrap.wrap(row['prompt'], 34)
        draw.multiline_text((x+8, y+204), '\n'.join(lines[:3]), font=_font(14), spacing=2, fill='white')
    path = out / 'storyboard.jpg'
    board.save(path, quality=90)
    return path


def _timestamp(frame, sep=','):
    ms = round(frame * 1000 / FPS)
    seconds, ms = divmod(ms, 1000)
    mins, seconds = divmod(seconds, 60)
    hours, mins = divmod(mins, 60)
    return f'{hours:02d}:{mins:02d}:{seconds:02d}{sep}{ms:03d}'


def _subtitles(plan, out):
    srt, vtt = [], ['WEBVTT\n']
    pos = 0
    for shot in plan['shots']:
        end = pos + shot['seconds'] * FPS
        caption = re.sub(r'\s+', ' ', shot['narration']).strip()
        if caption:
            line = f'{_timestamp(pos)} --> {_timestamp(end)}'
            srt.append(f'{len(srt)+1}\n{line}\n{caption}\n')
            vtt.append(line.replace(',', '.') + '\n' + caption + '\n')
        pos = end
    if not srt:
        return []
    files = []
    for ext, lines in (('srt', srt), ('vtt', vtt)):
        path = out / ('napisy.' + ext)
        path.write_text('\n'.join(lines)+'\n', encoding='utf-8')
        files.append(path)
    return files


def _backing(path, seconds, brief, seed):
    # A lightweight original instrumental sketch. Deterministic notes and
    # percussion are synthesized locally, with no sample or licensing dependency.
    rate = 24000
    mood = brief.casefold()
    bpm = 82 if re.search(r'spok|calm|soft|ambient|woln', mood) else 124
    beat = 60 / bpm
    rng = np.random.default_rng(seed)
    samples = np.zeros(seconds * rate, dtype=np.float32)
    for i in range(math.ceil(seconds / beat)):
        begin = round(i * beat * rate)
        block = min(round(beat * rate), len(samples) - begin)
        if block <= 0:
            break
        t = np.arange(block) / rate
        f = (130.8128, 155.5635, 174.6141, 116.5409)[(i // 4) % 4]
        bass = .19 * np.sin(2*np.pi*f*t) * (1 - np.exp(-70*t)) * np.exp(-7*t)
        kick = .26 * np.sin(2*np.pi*(44*t + 1.8*(1-np.exp(-30*t)))) * np.exp(-18*t)
        hat = .032 * rng.standard_normal(block) * np.exp(-48*t)
        samples[begin:begin+block] = bass + kick + hat
    fade = min(len(samples), rate // 3)
    samples[-fade:] *= np.linspace(1.0, 0.0, fade)
    with wave.open(str(path), 'wb') as wav:
        wav.setparams((1, 2, rate, 0, 'NONE', ''))
        wav.writeframes((samples * 32767).astype('<i2').tobytes())


def _voice_track(plan, stage):
    from performance import speak
    result = stage / 'voice.wav'
    rate = 24000
    with wave.open(str(result), 'wb') as dest:
        dest.setparams((1, 2, rate, 0, 'NONE', ''))
        for i, row in enumerate(plan['shots']):
            length = row['seconds'] * rate
            if row['narration']:
                raw, timed = stage / f'voice-{i}.wav', stage / f'timed-{i}.wav'
                speak(row['narration'], raw)
                with wave.open(str(raw), 'rb') as wav:
                    actual = wav.getnframes() / wav.getframerate()
                pace = max(1, actual / row['seconds'])
                if pace > 1.8:
                    raise ValueError(f'Nagranie ujęcia {i+1} trwa {actual:.1f} s. Skróć tekst lub wydłuż ujęcie.')
                _ff('-i', raw, '-af', f'atempo={pace:.7f},apad', '-t', row['seconds'], '-ar', rate, '-ac', 1, '-c:a', 'pcm_s16le', timed)
                with wave.open(str(timed), 'rb') as wav:
                    data = wav.readframes(length)
                dest.writeframes(data.ljust(length*2, b'\0'))
            else:
                dest.writeframes(b'\0' * (length*2))
    return result


def _prepare_audio(plan, files, params, stage):
    music = files.get('music')
    voice = files.get('audio')
    if not voice and params.get('voice', True) and any(row['narration'] for row in plan['shots']):
        voice = _voice_track(plan, stage)
    if not music and plan.get('music_brief') and params.get('soundtrack', True):
        music = stage / 'music.wav'
        length = sum(row['seconds'] for row in plan['shots'])
        seed = params.get('seed')
        if seed in (None, ''):
            seed = plan.get('seed', 42)
        _backing(music, length, str(plan['music_brief']), _int(seed, 0, 2**32-1, 'Ziarno'))
    return voice, music


def _export(plan, clips, subs, audio, params, stage, out):
    listing = stage / 'shots.txt'
    # Safe ASCII aliases keep FFmpeg's concat list independent of source names.
    for i, clip in enumerate(clips):
        try:
            os.link(clip, stage / f'shot{i}.mp4')
        except OSError:
            shutil.copyfile(clip, stage / f'shot{i}.mp4')
    listing.write_text(''.join(f"file 'shot{i}.mp4'\n" for i in range(len(clips))), encoding='ascii')
    args = ['-f','concat','-safe','1','-i', listing]
    tracks = []
    voice, music = audio
    length = sum(r['seconds'] for r in plan['shots'])
    volume = float(params.get('music_volume', .30))
    if not math.isfinite(volume) or not 0 <= volume <= 1:
        raise ValueError('Głośność muzyki wymaga wartości od 0 do 1.')
    labels, filters = [], []
    for path, label, gain in ((voice, 'narration', 1.0), (music, 'music', volume)):
        if path:
            args += (['-stream_loop','-1'] if label == 'music' else []) + ['-i', path]
            idx = len(labels) + 1
            filters.append(f'[{idx}:a:0]aresample=48000,volume={gain:.5f},apad,atrim=duration={length}[{label}]')
            labels.append('[' + label + ']')
            tracks.append(label)
    if subs:
        args += ['-i', subs[0]]
    if labels:
        join = ''.join(labels) + (f'amix=inputs={len(labels)}:normalize=0,' if len(labels) > 1 else '') + 'alimiter=limit=0.95[a]'
        args += ['-filter_complex', ';'.join(filters + [join])]
    args += ['-map', '0:v:0', '-c:v', 'copy']
    if labels:
        args += ['-map','[a]','-c:a','aac','-ac','2','-b:a','160k']
    if subs:
        args += ['-map',f'{len(labels)+1}:s:0','-c:s','mov_text','-metadata:s:s:0','language=pol','-disposition:s:0','default']
    result = out / 'film.mp4'
    _ff(*args, '-movflags', '+faststart', '-t', length, result)
    return result, tracks


def run(op, p, files, out, progress):
    out = Path(out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    if op == 'video':
        return _video(p, files, out, progress)
    if op not in ('plan', 'copilot'):
        raise ValueError('Nieznana operacja wideo.')
    plan = _plan(p, files)
    if op == 'plan':
        return _produce(plan, op, p, files, out, progress)
    # One CPU worker handles Piper and audio synthesis while the owning worker
    # runs scene jobs in order. The final mux awaits both branches.
    with tempfile.TemporaryDirectory(prefix='audio-', dir=out) as tmp:
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix='kadr-audio') as pool:
            audio = pool.submit(_prepare_audio, plan, files, p, Path(tmp))
            return _produce(plan, op, p, files, out, progress, audio)


def _produce(plan, op, p, files, out, progress, audio=None):
    rows = plan['shots']
    size = (plan['width'], plan['height'])
    p = dict(p)
    # Reopening just the plan retains the exact seed and render profile originally
    # used for the other scenes, even if a fresh form does not specify a seed.
    for key, fallback in (('seed', 42), ('image_backend', 'cpu'), ('strength', None)):
        value = p.get(key)
        if key == 'image_backend' and not value:
            value = p.get('backend')
        if value in (None, ''):
            value = plan.get(key, fallback)
        if value is not None:
            p[key] = plan[key] = value
    if files.get('mask') and not p.get('shot_index'):
        candidates = [i+1 for i,row in enumerate(rows) if row['revision'] != row.get('rendered_revision','')]
        if not candidates:
            candidates = [i+1 for i,row in enumerate(rows) if row['revision']]
        if len(candidates) != 1:
            raise ValueError('Wskaż numer zmienianego ujęcia, aby przypisać maskę do jednej sceny.')
        p = dict(p, shot_index=candidates[0])
    cache = ShotCache(out, p)
    # Preview mode can explicitly skip synthesis for a fast text-only plan.
    render = op == 'copilot' or p.get('previews', True)
    thumbnails, clips, attachments = [], [], []
    now = 0
    if render:
        master, label = cache.master(plan, files, _range_progress(progress, 0, 18))
        master_hash = _file_hash(master)
        plan['reference'] = label
        # Keep an uploaded reference available when reopening the plan without uploads.
        key = _hash(['reference-bytes', master_hash])
        master, _ = cache.asset(key, '.png', lambda tmp: _save_as_png(master, tmp))
        plan['master_key'] = key
        master_hash = _file_hash(master)
        published = out / 'referencja.png'
        shutil.copyfile(master, published)
        attachments.append(published)
    for i, row in enumerate(rows):
        row['start_frame'], row['end_frame'] = now, now + row['seconds'] * FPS
        now = row['end_frame']
        if render:
            progress(18 + round(i / len(rows) * 65), f'Ujęcie {i+1} z {len(rows)}')
            cb = _range_progress(progress, 18+i*65/len(rows), 18+(i+1)*65/len(rows))
            still = cache.still(i, row, master, master_hash, files, _range_progress(cb,0,65))
            dest = out / f'kadr-{i+1:02d}.png'
            shutil.copyfile(still, dest)
            thumbnails.append(dest)
            attachments.append(dest)
            # Fast previews share exactly the cached camera clip with the final
            # export. Expensive neural clips are made only at the export stage.
            preview_row = row if op == 'copilot' or row['video_engine']=='camera' else dict(row, video_engine='camera')
            clip = cache.clip(i, preview_row, still, size, _range_progress(cb,65,100))
            clips.append(clip)
            preview = out / f'ujecie-{i+1:02d}.mp4'
            shutil.copyfile(clip, preview)
            attachments.append(preview)
            row['preview_file'] = preview.name
        else:
            thumbnails.append(files.get('image'))
    # Rendering the contact sheet is independent of WAV synthesis and final mux.
    with ThreadPoolExecutor(max_workers=1) as pool:
        board = pool.submit(_storyboard, plan, thumbnails, out)
        result = []
        if op == 'copilot':
            progress(86, 'Miks audio, napisy i eksport filmu')
            subs = _subtitles(plan, out) if p.get('subtitles', True) else []
            with tempfile.TemporaryDirectory(dir=out) as temp:
                film, tracks = _export(plan, clips, subs, audio.result(), p, Path(temp), out)
            plan.update(audio_tracks=tracks, subtitles=bool(subs))
            result += [film, *subs]
        board_path = board.result()
    plan['total_frames'], plan['duration_seconds'] = now, now/FPS
    plan_path = out / 'plan.json'
    _write_json(plan_path, plan)
    result += [plan_path, board_path, *attachments]
    progress(100, 'Pliki projektu zapisane')
    return {'files': [str(path) for path in result], 'engine': 'Storyboard, pamięć ujęć i montaż FFmpeg',
            'plan': plan}


def _save_as_png(image, folder):
    path = folder / 'master.png'
    _read_image(image).save(path)
    return path
