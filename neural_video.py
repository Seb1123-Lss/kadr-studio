"""Local, queued ComfyUI video inference. No model download or service restart."""
import io
import json
import os
import time
import uuid
import hashlib
import shutil
import tempfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, quote, urlsplit
from urllib.request import Request, ProxyHandler, build_opener

from PIL import Image, ImageOps

CAMERA_PROMPTS = {
    'static': 'The camera remains locked on a tripod.',
    'zoom_in': 'Slow smooth camera dolly in towards the subject.',
    'zoom_out': 'The camera slowly pulls back from the subject.',
    'pan_left': 'Slow leftward camera movement.',
    'pan_right': 'Slow rightward camera movement.',
}
OPENER = build_opener(ProxyHandler({}))
RIFE_REV = '321b593c5f36c26f5b08fa2838dcf5eece382fa0'
RIFE_DIGEST = '76e4cef9ab42fa7dd4e8f6e4aba47462051e3faa969e4bca6479784fbab0ac6f'


def rife_path():
    return Path(os.environ.get('KADR_RIFE_PATH') or 'D:/KadrStudio/models/rife/rife49.onnx')


def prepare_rife():
    """Explicit setup. Verify disk space, write access and pinned upstream digest."""
    from urllib.request import urlopen
    path = rife_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file():
        with path.open('rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() == RIFE_DIGEST:
                return path
        raise RuntimeError('Zastany plik modelu ma inną sumę SHA-256.')
    if shutil.disk_usage(path.parent).free < 50_000_000:
        raise OSError('Pobranie modelu RIFE wymaga co najmniej 50 MB wolnego miejsca.')
    prefix = 'https://huggingface.co/edgetools/rife/resolve/' + RIFE_REV + '/'
    with tempfile.TemporaryDirectory(dir=path.parent) as work:
        temp = Path(work)
        with urlopen(prefix+'rife49.onnx', timeout=90) as inp, (temp/'rife.onnx').open('wb') as out:
            shutil.copyfileobj(inp, out)
        with (temp/'rife.onnx').open('rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != RIFE_DIGEST:
                raise ValueError('Niezgodna suma SHA-256 wag RIFE.')
        with urlopen(prefix+'LICENSE', timeout=30) as licence:
            (temp/'LICENSE').write_bytes(licence.read(8192))
        os.replace(temp/'LICENSE', path.with_name('LICENSE-RIFE.txt'))
        os.replace(temp/'rife.onnx', path)
    return path


def _request(route, data=None, headers=None, timeout=30):
    base = os.environ.get('KADR_COMFY_URL', 'http://127.0.0.1:8189').rstrip('/')
    parsed = urlsplit(base)
    if parsed.scheme not in ('http', 'https') or parsed.hostname not in ('127.0.0.1', 'localhost', '::1'):
        raise ValueError('Silnik wideo wymaga lokalnego adresu ComfyUI.')
    req = Request(base + route, data=data, headers=headers or {})
    try:
        with OPENER.open(req, timeout=timeout) as response:
            return response.read()
    except HTTPError as error:
        note = error.read(2000).decode(errors='replace')
        raise RuntimeError(f'ComfyUI HTTP {error.code}: {note}') from error


def _upload(path):
    with Image.open(path) as original:
        image = ImageOps.exif_transpose(original).convert('RGB')
        image.thumbnail((1536, 1536))
        payload = io.BytesIO()
        image.save(payload, format='PNG')
    name = 'kadr_' + uuid.uuid4().hex + '.png'
    boundary = 'kadr' + uuid.uuid4().hex
    prefix = (f'--{boundary}\r\nContent-Disposition: form-data; name="image"; '
              f'filename="{name}"\r\nContent-Type: image/png\r\n\r\n')
    data = prefix.encode() + payload.getvalue() + f'\r\n--{boundary}--\r\n'.encode()
    result = json.loads(_request('/upload/image', data, {'Content-Type': 'multipart/form-data; boundary=' + boundary}))
    return '/'.join(filter(None, (result.get('subfolder'), result['name'])))


def workflow(engine, width, height, seconds, prompt, seed, first=None, last=None):
    """Build a low-memory graph in the node dialect of the installed local engine."""
    graph = {}

    def put(name, kind, **inputs):
        graph[name] = {'class_type': kind, 'inputs': inputs}
        return [name, 0]

    # The lightweight preview uses 8 motion samples per second. LTX and Wan
    # require temporal lengths of 8*n+1 and 4*n+1, respectively.
    length = seconds * 8 + 1
    if engine == 'ltx':
        loader = put('checkpoint', 'CheckpointLoaderSimple', ckpt_name='ltxv-2b-0.9.6-distilled-04-25.safetensors')
        clip = put('encoder', 'CLIPLoader', clip_name='t5xxl_fp8_e4m3fn_scaled.safetensors', type='ltxv', device='cpu')
        vae = ['checkpoint', 2]
    elif engine == 'wan':
        loader = put('weights', 'UnetLoaderGGUF', unet_name='Wan2.2-TI2V-5B-Q4_K_M.gguf')
        loader = put('sampling', 'ModelSamplingSD3', model=loader, shift=8.0)
        clip = put('encoder', 'CLIPLoaderGGUF', clip_name='umt5-xxl-encoder-Q4_K_M.gguf', type='wan')
        vae = put('vae', 'VAELoader', vae_name='wan2.2_vae.safetensors')
    else:
        raise ValueError('Nieznany model wideo.')
    positive = put('positive', 'CLIPTextEncode', clip=clip, text=prompt)
    negative = put('negative', 'CLIPTextEncode', clip=clip, text='flicker, text, watermark, distorted objects, blurry')

    # Use multiples of 32 for both model families. Output is cropped to the
    # requested aspect only after sampling. No large latent batch on this GPU.
    scale = min(1.0, 384 / max(width, height))
    w, h = [max(64, round(side * scale / 32) * 32) for side in (width, height)]
    shape = dict(width=w, height=h, length=length, batch_size=1)

    def guide(name, filename):
        raw = put(name, 'LoadImage', image=filename)
        return put(name + '_scaled', 'ImageScale', image=raw, width=w, height=h, upscale_method='lanczos', crop='center')

    if engine == 'ltx':
        if first:
            put('latent', 'LTXVImgToVideo', positive=positive, negative=negative, vae=vae,
                image=guide('first', first), strength=1.0, **shape)
            positive, negative, latent = ['latent', 0], ['latent', 1], ['latent', 2]
        else:
            latent = put('latent', 'EmptyLTXVLatentVideo', **shape)
        if last:
            put('end', 'LTXVAddGuide', positive=positive, negative=negative, latent=latent, vae=vae,
                image=guide('last', last), frame_idx=-1, strength=1.0)
            positive, negative, latent = ['end', 0], ['end', 1], ['end', 2]
        put('timing', 'LTXVConditioning', positive=positive, negative=negative, frame_rate=8.0)
        sampler = put('sampler', 'KSamplerSelect', sampler_name='euler')
        sigmas = put('sigmas', 'LTXVScheduler', steps=8, max_shift=2.05, base_shift=.95,
                     stretch=True, terminal=.1, latent=latent)
        samples = put('diffusion', 'SamplerCustom', model=loader, add_noise=True, noise_seed=seed,
                      cfg=1.0, positive=['timing', 0], negative=['timing', 1], sampler=sampler,
                      sigmas=sigmas, latent_image=latent)
        if last:
            put('crop_guides', 'LTXVCropGuides', positive=['timing', 0], negative=['timing', 1], latent=samples)
            samples = ['crop_guides', 2]
    else:
        if first:
            shape['start_image'] = guide('first', first)
        latent = put('latent', 'Wan22ImageToVideoLatent', vae=vae, **shape)
        samples = put('diffusion', 'KSampler', model=loader, seed=seed, steps=20, cfg=4.0,
                      sampler_name='uni_pc', scheduler='simple', positive=positive, negative=negative,
                      latent_image=latent, denoise=1.0)
    frames = put('decode', 'VAEDecodeTiled', samples=samples, vae=vae, tile_size=256, overlap=32,
                 temporal_size=32, temporal_overlap=8)
    put('save', 'SaveImage', images=frames, filename_prefix='KadrStudio/' + uuid.uuid4().hex + '/frame')
    return graph


def generate(engine, width, height, seconds, prompt, seed, first, last, camera, folder, progress):
    if seconds > 4:
        raise ValueError('Profil 8 GB dopuszcza maksymalnie 4 sekundy na ujęcie LTX lub Wan.')
    if engine == 'wan' and last:
        raise ValueError('Końcową klatkę w modelu dyfuzyjnym obsługuje LTX. Wybierz LTX lub montaż kamerowy.')
    folder = Path(folder)
    folder.mkdir(exist_ok=True, parents=True)
    graph = workflow(engine, width, height, seconds, prompt + ' ' + CAMERA_PROMPTS[camera], seed,
                     _upload(first) if first else None, _upload(last) if last else None)
    payload = json.dumps({'prompt': graph, 'client_id': str(uuid.uuid4())}).encode()
    submission = json.loads(_request('/prompt', payload, {'Content-Type': 'application/json'}))
    job = submission['prompt_id']
    if not isinstance(job, str) or not job:
        raise RuntimeError('ComfyUI nie przyjął zadania.')
    # Persist the engine receipt even if the local front-end is later stopped.
    (folder / 'comfy.json').write_text(json.dumps({'prompt_id': job, 'engine': engine}), encoding='utf-8')
    progress(8, f'Zadanie w lokalnej kolejce ComfyUI · {job}')
    deadline = time.monotonic() + 6 * 3600
    last_queue_check, missing_checks, network_errors = 0, 0, 0
    while time.monotonic() < deadline:
        try:
            history = json.loads(_request('/history/' + quote(job)) or b'{}').get(job)
            if not history and time.monotonic() - last_queue_check >= 15:
                state = json.loads(_request('/queue'))
                active = [item[1] for item in state.get('queue_running', [])]
                waiting = [item[1] for item in state.get('queue_pending', [])]
                if job in active:
                    progress(16, f'Silnik {engine.upper()} generuje ujęcie')
                elif job in waiting:
                    progress(9, f'Zadanie oczekuje w ComfyUI · {len(active)+len(waiting)} aktywnych i oczekujących')
                # Two observations allow for completion moving the job from
                # the queue into history between these two HTTP reads.
                missing_checks = missing_checks + 1 if job not in active and job not in waiting else 0
                if missing_checks >= 2:
                    raise RuntimeError(f'ComfyUI utracił zadanie {job} przed zapisem wyniku.')
                last_queue_check = time.monotonic()
            network_errors = 0
        except (OSError, ValueError) as exc:
            network_errors += 1
            if network_errors >= 10:
                raise ConnectionError(f'Utracono połączenie z ComfyUI. Sprawdź lokalne zadanie {job}.') from exc
            time.sleep(3)
            continue
        if history:
            if history['status'].get('status_str') != 'success':
                details = [v.get('exception_message', '') for k, v in history['status'].get('messages', [])
                           if k == 'execution_error']
                raise RuntimeError('Błąd modelu wideo. ' + ' '.join(details)[:800])
            break
        time.sleep(3)
    else:
        raise TimeoutError(f'Upłynął czas oczekiwania na ComfyUI. Identyfikator {job}.')
    images = history.get('outputs', {}).get('save', {}).get('images', [])
    expected = seconds * 8 + 1
    if len(images) != expected:
        raise RuntimeError(f'Model zwrócił {len(images)} klatek. Oczekiwano {expected}.')
    paths = []
    for number, ref in enumerate(images):
        query = {key: ref[key] for key in ('type', 'filename', 'subfolder') if key in ref}
        target = folder / f'frame-{number:04d}.png'
        target.write_bytes(_request('/view?' + urlencode(query)))
        paths.append(target)
    progress(90, f'Odebrano {len(paths)} klatek z modelu {engine.upper()}')
    return paths


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--prepare-rife', action='store_true', help='Pobierz bezpłatne wagi RIFE 4.9 (21,5 MB) z licencją MIT.')
    if parser.parse_args().prepare_rife:
        print(prepare_rife())
