"""Lokalna dyfuzja obrazów na CPU. Model oraz zestaw wejściowy są wybierane jawnie."""
import functools
import html
import io
import json
import math
import os
from pathlib import Path
import re
import secrets
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import uuid

import numpy as np
from PIL import Image, ImageChops, ImageFilter, ImageOps
from prepare_image_model import MODEL_PATH

SIZE = (512, 512)
SCALE = Image.Resampling.LANCZOS
OPS = {"txt2img", "img2img", "style", "fusion", "inpaint", "outpaint"}
CPU_MODEL = "SDXS-512-DreamShaper · ONNX CPU"
COMFY_MODEL = "Stable Diffusion 1.5 · ComfyUI"
def translation_path():
    models = Path(os.environ.get("KADR_DATA", "D:/KadrStudio")) / "models"
    configured = os.environ.get("KADR_TRANSLATION_DIR")
    pointer = models / "translation.path"
    if not configured and pointer.is_file():
        configured = pointer.read_text(encoding="utf-8-sig").strip()
    return Path(configured) if configured else models / "translation"


LANGUAGE_PATH = translation_path()

def cpu_ready():
    required = ["vocab.json", "merges.txt", "decoder.onnx", "encoder.onnx",
                "text_encoder.onnx", "text_encoder.external.onnx", "unet.onnx", "unet.external.onnx"]
    return all((MODEL_PATH / name).is_file() for name in required)

def prompt_english(prompt, language="auto"):
    """Use the already installed offline PL→EN translator when available."""
    if language == "en" or not (LANGUAGE_PATH / "translate-pl_en-1_9/model/model.bin").exists():
        return prompt
    libraries = str(LANGUAGE_PATH / "python312")
    if libraries not in sys.path:
        sys.path.append(libraries)
    try:
        from lingua import Language, LanguageDetectorBuilder
        if language == "auto":
            detector = LanguageDetectorBuilder.from_languages(Language.POLISH, Language.ENGLISH).with_low_accuracy_mode().build()
            if detector.detect_language_of(prompt) != Language.POLISH:
                return prompt
        import ctranslate2
        import sentencepiece
    except (ImportError, OSError):
        return prompt
    root = LANGUAGE_PATH / "translate-pl_en-1_9"
    sp = sentencepiece.SentencePieceProcessor(model_file=str(root / "sentencepiece.model"))
    translator = ctranslate2.Translator(str(root/"model"), device="cpu", compute_type="int8", inter_threads=1, intra_threads=2)
    sentences = [s for s in re.split(r"(?<=[.!?])\s+|\n+", prompt) if s]
    pieces = [sp.encode(s, out_type=str) for s in sentences]
    result = translator.translate_batch(pieces, beam_size=3, max_decoding_length=192)
    return " ".join(sp.decode(r.hypotheses[0]).replace("▁"," ").strip() for r in result) or prompt

@functools.lru_cache(maxsize=1)
def clip_vocabulary():
    vocab = json.loads((MODEL_PATH / "vocab.json").read_text(encoding="utf-8"))
    lines = (MODEL_PATH / "merges.txt").read_text(encoding="utf-8").splitlines()
    ranks = {tuple(line.split()): i for i, line in enumerate(lines[1:]) if line.strip()}
    visible = list(range(33, 127)) + list(range(161, 173)) + list(range(174, 256))
    chars = visible.copy()
    for b in range(256):
        if b not in visible:
            visible.append(b)
            chars.append(256 + len(chars) - 188)
    return vocab, ranks, {b: chr(c) for b,c in zip(visible, chars)}

def tokens(text):
    vocab, ranks, encode = clip_vocabulary()
    ids = [vocab["<|startoftext|>"]]
    text = unicodedata.normalize("NFC", html.unescape(html.unescape(text))).lower()
    for match in re.finditer(r"'s|'t|'re|'ve|'m|'ll|'d|[^\W\d_]+|\d|[^\s\w]+|_", text, re.UNICODE):
        chars = [encode[b] for b in match.group().encode("utf-8")]
        chars[-1] += "</w>"
        while len(chars) > 1:
            pairs = set(zip(chars, chars[1:]))
            pair = min(pairs, key=lambda x: ranks.get(x, 10**9))
            if pair not in ranks:
                break
            merged, i = [], 0
            while i < len(chars):
                if i+1 < len(chars) and tuple(chars[i:i+2]) == pair:
                    merged.append(chars[i]+chars[i+1])
                    i += 2
                else:
                    merged.append(chars[i])
                    i += 1
            chars = merged
        ids.extend(vocab[t] for t in chars)
    end = vocab["<|endoftext|>"]
    ids = ids[:76] + [end]
    return np.asarray([ids + [end] * (77 - len(ids))], dtype=np.int32)

def infer(name, inputs):
    import onnxruntime as ort
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = max(1, min(6, int(os.environ.get("KADR_CPU_THREADS", "3"))))
    opts.inter_op_num_threads = 1
    opts.enable_cpu_mem_arena = False
    opts.enable_mem_pattern = False
    opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    compact = MODEL_PATH / "compact" / "manifest.json"
    if name in ("text_encoder", "unet") and compact.exists():
        network = json.loads(compact.read_text(encoding="utf-8"))[name]
        parts = network["parts"]
        last_use = {k: i for i, part in enumerate(parts) for k in part["inputs"]}
        values = dict(inputs)
        for index, part in enumerate(parts):
            session = ort.InferenceSession(str(compact.parent / part["file"]), sess_options=opts, providers=["CPUExecutionProvider"])
            feed = {item.name: typed(values[item.name], item) for item in session.get_inputs()}
            values.update(zip(part["outputs"], session.run(part["outputs"], feed)))
            del feed, session
            for key in part["inputs"]:
                if last_use[key] == index and key != network["output"]:
                    values.pop(key, None)
        return values[network["output"]]
    filename = name + (".external.onnx" if name in {"text_encoder", "unet"} else ".onnx")
    session = ort.InferenceSession(str(MODEL_PATH / filename), sess_options=opts, providers=["CPUExecutionProvider"])
    feed = {item.name: typed(inputs[item.name], item) for item in session.get_inputs()}
    return session.run([session.get_outputs()[0].name], feed)[0]

def typed(array, item):
    if item.type == "tensor(int64)":
        array = array.astype(np.int64, copy=False)
    if item.type == "tensor(int32)":
        array = array.astype(np.int32, copy=False)
    return array

def image_tensor(image):
    arr = np.asarray(image.resize(SIZE, SCALE), dtype=np.float32) / 127.5 - 1
    return np.ascontiguousarray(arr.transpose(2, 0, 1)[None])

def cpu_diffusion(text, seed, guide, mask, strength, progress):
    if not cpu_ready():
        raise RuntimeError("Brak przygotowanego SDXS na dysku. Sprawdź KADR_SDXS_DIR lub uruchom prepare_image_model.py --download.")
    progress(15, "Kodowanie opisu przez CLIP na CPU")
    conditioning = infer("text_encoder", {"input_ids": tokens(text)})
    noise = np.random.default_rng(seed).standard_normal((1,4,64,64), dtype=np.float32)
    # This distilled U-Net was trained at t=999. Keep that time even in guided
    # mode. Source latents bias spatial noise; pixel/latent compositing controls fidelity.
    base = None if guide is None else infer("encoder", {"image": image_tensor(guide)})
    step = 999
    sigma = np.float32(14.614646911621094)
    if base is not None:
        bias = .08 + .28*(1-strength)
        noise = np.float32(math.sqrt(1-bias**2))*noise + np.float32(bias)*base
    x = sigma * noise
    progress(42, "Generowanie obrazu przez SDXS na CPU")
    eps = infer("unet", {"sample": x / np.float32(math.sqrt(1+sigma*sigma)),
                         "timestep": np.array([step],dtype=np.float32), "encoder_hidden_states": conditioning})
    latents = x - np.float32(sigma)*eps
    if guide is not None and mask is not None:
        spatial = np.asarray(mask.resize((64,64),Image.Resampling.BILINEAR),dtype=np.float32)[None,None]/255
        latents = spatial*latents + (1-spatial)*base
    progress(82, "Dekodowanie obrazu")
    result = infer("decoder", {"latents": latents})
    rgb = np.clip(np.rint((result[0].transpose(1,2,0) + 1)*127.5), 0, 255).astype("uint8")
    return Image.fromarray(rgb)

def _json_url(url, data=None):
    headers={"Content-Type":"application/json"} if data is not None else {}
    req=urllib.request.Request(url,data=json.dumps(data).encode() if data is not None else None,headers=headers)
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.load(res)

def _upload(url, img):
    filename = "kadr-" + uuid.uuid4().hex + ".png"
    buf=io.BytesIO()
    img.save(buf,"PNG")
    boundary=uuid.uuid4().hex
    body=(f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="{filename}"\r\n'
          'Content-Type: image/png\r\n\r\n').encode()+buf.getvalue()+f'\r\n--{boundary}--\r\n'.encode()
    req=urllib.request.Request(url+"/upload/image",data=body,headers={"Content-Type":"multipart/form-data; boundary="+boundary})
    with urllib.request.urlopen(req,timeout=20) as r:
        result=json.load(r)
    return "/".join(filter(None, [result.get("subfolder"),result["name"]]))

def comfy_diffusion(text, seed, guide, mask, strength, progress):
    url=os.environ.get("KADR_COMFY_URL","http://127.0.0.1:8189").rstrip("/")
    parsed=urllib.parse.urlsplit(url)
    if parsed.scheme!="http" or parsed.hostname not in ("localhost","127.0.0.1","::1"):
        raise ValueError("KADR_COMFY_URL musi wskazywać lokalny serwer HTTP ComfyUI.")
    queue=_json_url(url+"/queue")
    if queue.get("queue_running") or queue.get("queue_pending"):
        raise RuntimeError("ComfyUI pracuje nad innym zadaniem. Wybierz SDXS na CPU lub ponów po zwolnieniu GPU.")
    def node(t,**inputs): return {"class_type":t,"inputs":inputs}
    graph={
        "1":node("CheckpointLoaderSimple",ckpt_name=os.environ.get("KADR_SD15_CHECKPOINT","v1-5-pruned-emaonly.safetensors")),
        "2":node("CLIPTextEncode",clip=["1",1],text=text),
        "3":node("CLIPTextEncode",clip=["1",1],text="blurry, artifacts, watermark"),
        "4":node("EmptyLatentImage",width=512,height=512,batch_size=1),
        "5":node("KSampler",model=["1",0],seed=seed,steps=18,cfg=6.5,sampler_name="euler",scheduler="normal",
                 positive=["2",0],negative=["3",0],latent_image=["4",0],denoise=strength if guide is not None else 1.0),
        "6":node("VAEDecode",samples=["5",0],vae=["1",2]),
        "7":node("SaveImage",images=["6",0],filename_prefix="KadrStudio/obraz"),
    }
    if guide is not None:
        graph["8"]=node("LoadImage",image=_upload(url,guide.resize(SIZE,SCALE)))
        graph["4"]=node("VAEEncode",pixels=["8",0],vae=["1",2])
    if mask is not None:
        graph["9"]=node("LoadImageMask",image=_upload(url,mask.resize(SIZE).convert("RGB")),channel="red")
        graph["10"]=node("SetLatentNoiseMask",samples=["4",0],mask=["9",0])
        graph["5"]["inputs"]["latent_image"]=["10",0]
    progress(18,"Przekazywanie do lokalnego ComfyUI")
    pid=_json_url(url+"/prompt",{"prompt":graph,"client_id":uuid.uuid4().hex})["prompt_id"]
    for i in range(1200):
        hist=_json_url(url+"/history/"+pid).get(pid)
        if hist:
            if hist.get("status",{}).get("status_str")=="error":
                raise RuntimeError("Błąd generowania Stable Diffusion w ComfyUI. Sprawdź historię "+pid)
            pics=hist.get("outputs",{}).get("7",{}).get("images",[])
            if pics:
                img_url=url+"/view?"+urllib.parse.urlencode({k:pics[0][k] for k in ("filename","subfolder","type")})
                with urllib.request.urlopen(img_url,timeout=30) as res, Image.open(io.BytesIO(res.read())) as img:
                    return img.convert("RGB")
        if i % 25 == 0:
            progress(38, "Oczekiwanie na Stable Diffusion")
        time.sleep(1.5)
    raise TimeoutError("Upłynął czas oczekiwania; zadanie ComfyUI: "+pid)

def load_input(files, key, mode="RGB"):
    if not files.get(key):
        raise ValueError("Brak pliku wejściowego: " + key)
    with Image.open(files[key]) as image:
        if max(image.size)>8192 or image.width*image.height>10000000:
            raise ValueError("Maksymalny rozmiar obrazu wejściowego to 10 megapikseli i 8192 px na bok.")
        return ImageOps.exif_transpose(image).convert(mode)

def color_transfer(content, style):
    """Match reference channel statistics in CIELAB while retaining the subject's luminance detail."""
    from PIL import ImageCms
    rgb=ImageCms.createProfile("sRGB")
    lab=ImageCms.createProfile("LAB")
    to_lab=ImageCms.buildTransformFromOpenProfiles(rgb,lab,"RGB","LAB")
    to_rgb=ImageCms.buildTransformFromOpenProfiles(lab,rgb,"LAB","RGB")
    a=np.asarray(ImageCms.applyTransform(content,to_lab),dtype=np.float32)
    b=np.asarray(ImageCms.applyTransform(style.resize(content.size,SCALE),to_lab),dtype=np.float32)
    # Pillow exposes signed Lab chroma in two's-complement byte channels.
    for arr in (a,b):
        arr[...,1:]=np.where(arr[...,1:]>=128,arr[...,1:]-256,arr[...,1:])
    am, bm = a.mean(axis=(0,1)), b.mean(axis=(0,1))
    ratio=np.clip(b.std(axis=(0,1))/np.maximum(a.std(axis=(0,1)),1),0.35,2.8)
    y=(a-am)*ratio+bm
    y[...,0]=0.30*a[...,0]+0.70*y[...,0]
    y[...,0]=np.clip(y[...,0],0,255)
    y[...,1:]=np.mod(np.rint(np.clip(y[...,1:],-128,127)),256)
    packed=Image.frombytes("LAB",content.size,np.rint(y).astype("uint8").tobytes())
    return ImageCms.applyTransform(packed,to_rgb)

def fusion_guide(a, b, mix):
    """Join two cropped references with a soft seam before diffusion harmonization."""
    w,h=a.size
    b=ImageOps.fit(b,a.size,method=SCALE)
    model=MODEL_PATH/"u2netp.onnx"
    if model.is_file():
        import onnxruntime as ort
        opt=ort.SessionOptions(); opt.intra_op_num_threads=2; opt.inter_op_num_threads=1
        opt.enable_cpu_mem_arena=False
        sess=ort.InferenceSession(str(model),sess_options=opt,providers=["CPUExecutionProvider"])
        rgb=np.asarray(a.resize((320,320),Image.Resampling.BILINEAR),dtype=np.float32)/255
        rgb=(rgb-np.float32([.485,.456,.406]))/np.float32([.229,.224,.225])
        weight=sess.run([sess.get_outputs()[0].name],{sess.get_inputs()[0].name:rgb.transpose(2,0,1)[None]})[0][0,0]
        span=float(np.ptp(weight))
        if span>.001:
            weight=(weight-weight.min())/span
            if .01<float(weight.mean())<.90:
                matte=Image.fromarray(np.uint8(np.clip(weight*255*min(1,2-2*mix),0,255))).resize(a.size,SCALE)
                bg=Image.blend(a,b,min(1.,2*mix))
                return Image.composite(a,bg,matte)
    axis=np.linspace(0,1,w,dtype=np.float32)
    t=np.clip((axis-(1-mix)+0.10)/0.20,0,1)
    t=t*t*(3-2*t)
    m=Image.fromarray(np.uint8(np.broadcast_to(t[None]*255,(h,w))))
    return Image.composite(b,a,m)

def _fraction(p, key, default):
    value=float(p.get(key,default))
    if not math.isfinite(value) or not 0<=value<=1:
        raise ValueError(f"{key} musi być w zakresie 0–1.")
    return value

def run(op, p, files, out, progress):
    if op not in OPS:
        raise ValueError("Nieobsługiwana operacja obrazu: "+str(op))
    prompt=str(p.get("prompt","")).strip()
    if not prompt and op not in ("fusion","style","outpaint"):
        raise ValueError("Podaj opis obrazu.")
    prompt=prompt or {"fusion":"coherent composition, realistic lighting", "style":"artistic illustration", "outpaint":"seamless continuation of the scene"}[op]
    if len(prompt)>4000:
        raise ValueError("Opis może zawierać do 4000 znaków.")
    seed=p.get("seed")
    seed=secrets.randbelow(2**32) if seed in ("",None) else int(seed)
    if not 0 <= seed < 2**63:
        raise ValueError("Ziarno musi być liczbą od 0 do 2⁶³−1.")
    backend=p.get("backend") or "cpu"
    if backend not in ("cpu","comfy"):
        raise ValueError("Wybierz silnik cpu albo comfy.")
    strength=_fraction(p,"strength",{"style":0.32,"fusion":0.34,"img2img":0.48,"outpaint":0.80,"inpaint":0.83}.get(op,1))
    guide=mask=source=None
    size=SIZE
    if op!="txt2img":
        source=load_input(files,"image")
        size=source.size
        guide=source
    if op=="fusion":
        b=load_input(files,"reference")
        guide=fusion_guide(source,b,_fraction(p,"mix",0.5))
    elif op=="style":
        if files.get("reference"):
            guide=color_transfer(source,load_input(files,"reference"))
        elif not str(p.get("prompt","")).strip():
            raise ValueError("Podaj opis stylu lub obraz referencyjny.")
    elif op=="inpaint":
        mask=load_input(files,"mask","L")
        if mask.size!=source.size:
            raise ValueError("Maska musi mieć te same wymiary co obraz. Biel wskazuje obszar do zmiany.")
        if mask.getextrema()[1]==0:
            raise ValueError("Maska jest całkiem czarna. Zaznacz bielą obszar do zmiany.")
        guide=Image.composite(source.filter(ImageFilter.GaussianBlur(max(4,min(size)/40))),source,mask)
    elif op=="outpaint":
        factor=float(p.get("expand_percent",25))/100
        if not math.isfinite(factor) or not 0.05<=factor<=1:
            raise ValueError("Rozszerzenie musi wynosić 5–100% na stronę.")
        dx,dy=max(1,round(source.width*factor)),max(1,round(source.height*factor))
        size=(source.width+2*dx,source.height+2*dy)
        if size[0]*size[1]>10000000 or max(size)>8192:
            raise ValueError("Po rozszerzeniu obraz przekroczyłby 10 megapikseli lub 8192 px na bok.")
        padded=np.pad(np.asarray(source),((dy,dy),(dx,dx),(0,0)),mode="reflect")
        guide=Image.fromarray(padded)
        mask=Image.new("L",size,255); mask.paste(0,(dx,dy,dx+source.width,dy+source.height))
        source=guide
    progress(5,"Przygotowanie opisu i referencji")
    text=prompt_english(prompt,p.get("language","auto"))
    func=cpu_diffusion if backend=="cpu" else comfy_diffusion
    if guide is not None and strength==0:
        result=guide.copy()
        engine="Kompozycja pikselowa · siła dyfuzji 0"
    else:
        if op=="inpaint":
            left,top,right,bottom=mask.getbbox()
            pad=max(8,round(max(right-left,bottom-top)*.18))
            roi=(max(0,left-pad),max(0,top-pad),min(size[0],right+pad),min(size[1],bottom+pad))
            local=guide.crop(roi)
            patch=func(text,seed,local,mask.crop(roi),strength,progress).resize(local.size,SCALE)
            result=source.copy()
            result.paste(patch,roi)
        else:
            result=func(text,seed,guide,mask,strength,progress).resize(size,SCALE)
        if backend=="cpu" and guide is not None and op!="inpaint":
            # Preserve structural detail from the guide after a one-step image update.
            weight = strength**1.65 if op!="outpaint" else .65*strength
            result = Image.blend(guide,result,weight)
        engine=CPU_MODEL if backend=="cpu" else COMFY_MODEL
    if mask is not None:
        soft=mask.filter(ImageFilter.GaussianBlur(max(2,min(size)/48)))
        soft=soft.point(lambda x:max(0,min(255,(x-120)*255/135)))
        result=Image.composite(result,source,ImageChops.multiply(mask,soft))
    out=Path(out); out.mkdir(parents=True,exist_ok=True)
    fn=out/("obraz-"+uuid.uuid4().hex[:12]+".png")
    result.save(fn,"PNG")
    with Image.open(fn) as check:
        check.verify()
    profile = "FP32"
    if backend == "cpu" and (MODEL_PATH / "compact" / "manifest.json").is_file():
        profile = "Etapowe wagi INT8, obliczenia FP32"
    return {"files":[str(fn.resolve())], "engine":engine, "seed":seed, "width":result.width, "height":result.height,
            "weight_profile":profile if backend=="cpu" else "ComfyUI", "model_prompt":text, "cost_pln":0,
            "native_model_size":list(SIZE)}
