"""Optional provider adapters. A quote authorizes one cloud request."""
import base64
import hashlib
import hmac
import json
import math
import mimetypes
import os
import re
import secrets
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

import director

SIGNING_KEY = secrets.token_bytes(32)
TABLE = {
    "flux": ("txt2img","FLUX 1.1 Pro · fal","FAL_KEY","https://fal.ai/models/fal-ai/flux-pro/v1.1"),
    "kling": ("video","Kling 3 Standard · fal","FAL_KEY","https://fal.ai/models/fal-ai/kling-video/v3/standard/image-to-video"),
    "gpt": ("plan","GPT-4o · OpenAI","OPENAI_API_KEY","https://developers.openai.com/api/docs/models/gpt-4o"),
    "eleven": ("voice","Multilingual v2 · ElevenLabs","ELEVENLABS_API_KEY","https://elevenlabs.io/pricing/api"),
    "fal_voice": ("voice","ElevenLabs Multilingual v2 · fal","FAL_KEY","https://fal.ai/models/fal-ai/elevenlabs/tts/multilingual-v2"),
    "fal_mask": ("inpaint","FLUX General Inpainting · fal","FAL_KEY","https://fal.ai/models/fal-ai/flux-general/inpainting"),
    "portrait": ("motion","LivePortrait · mimika twarzy · fal","FAL_KEY","https://fal.ai/models/fal-ai/live-portrait"),
    "sync": ("avatar","ElevenLabs i Sync Lipsync 2 · fal","FAL_KEY","https://fal.ai/models/fal-ai/sync-lipsync/v2"),
}
FAL_MODELS={"flux":"fal-ai/flux-pro/v1.1","kling":"fal-ai/kling-video/v3/standard/image-to-video",
            "fal_voice":"fal-ai/elevenlabs/tts/multilingual-v2","fal_mask":"fal-ai/flux-general/inpainting",
            "portrait":"fal-ai/live-portrait"}

def providers():
    return {key:{"op":op,"name":name,"key_present":bool(os.getenv(env)),"variable":env,"link":link,"live_test":False}
            for key,(op,name,env,link) in TABLE.items()}

def _rate(var):
    try: value=float(os.environ[var])
    except (KeyError,ValueError): raise ValueError("Ustaw stawkę ze swojego konta w "+var+" i uruchom studio ponownie.")
    if not math.isfinite(value) or value<=0: raise ValueError("Stawka musi być dodatnia.")
    return value

def terms(op,p,inputs):
    k=p.get("provider")
    if k not in TABLE or TABLE[k][0]!=op: raise ValueError("Dostawca nie obsługuje tej operacji.")
    prompt=str(p.get("prompt","")).strip()
    if k!="portrait" and not (k=="sync" and "audio" in inputs) and not str(p.get("text") or prompt).strip(): raise ValueError("Wpisz treść zadania.")
    if k not in {"kling","portrait","fal_mask","sync"} and inputs: raise ValueError("Ten adapter przyjmuje wyłącznie tekst. Usuń dodane pliki.")
    if k in {"flux","fal_mask"}:
        w,h=int(p.get("width",512)),int(p.get("height",512))
        if min(w,h)<256 or max(w,h)>1440: raise ValueError("Dozwolony bok obrazu FLUX to 256–1440 px.")
        if k=="fal_mask" and set(inputs)!={"image","mask"}: raise ValueError("FLUX Inpainting wymaga zdjęcia i maski.")
        cost=(0.04 if k=="flux" else 0.075)*math.ceil(w*h/1e6)
        scope="opis obrazu, format i ziarno"+(", zdjęcie i maska" if k=="fal_mask" else "")
    elif k=="kling":
        if set(inputs)-{"image","last"} or ("last" in inputs and "image" not in inputs): raise ValueError("Kling przyjmuje opis albo klatkę początkową z opcjonalną końcową.")
        seconds=int(p.get("seconds",5))
        if not 3<=seconds<=15: raise ValueError("Kling obsługuje od 3 do 15 sekund.")
        cost=seconds*(_rate("KADR_KLING_USD_PER_SECOND") if os.getenv("KADR_KLING_USD_PER_SECOND") else .084)
        scope="opis i ruch kamery"+(", pierwsza klatka" if "image" in inputs else "")+(" i ostatnia klatka" if "last" in inputs else "")
    elif k=="gpt":
        # Quote uses input bytes as a conservative token estimate, including tool schema.
        payload=gpt_payload(p)
        cost=len(json.dumps(payload,ensure_ascii=False).encode())*2.5/1e6+1500*10/1e6
        scope="brief i specyfikacja scenopisu"
    elif k=="portrait":
        if set(inputs)!={"image","video"}: raise ValueError("LivePortrait wymaga portretu i wideo referencyjnego.")
        cost=_rate("KADR_PORTRAIT_ESTIMATE_USD")
        scope="portret i nagranie sterujące mimiką"
    elif k=="sync":
        if "image" not in inputs or set(inputs)-{"image","audio"}: raise ValueError("Dodaj portret oraz tekst lub nagranie.")
        limit=int(p.get("seconds",15))
        if not 1<=limit<=30: raise ValueError("Maksymalna długość do wyceny wynosi 1–30 sekund.")
        cost=limit*_rate("KADR_SYNC_USD_PER_SECOND")
        if "audio" not in inputs:
            cost+=len(str(p.get("text") or prompt))*_rate("KADR_FAL_VOICE_USD_PER_1000")/1000
        scope=f"portret i nagranie (maks. {limit} s)"+("; tekst do ElevenLabs" if "audio" not in inputs else "")
    else:
        if k=="eleven" and not re.fullmatch(r"[A-Za-z0-9_-]{4,100}",os.getenv("KADR_ELEVEN_VOICE_ID","")):
            raise ValueError("Ustaw identyfikator głosu KADR_ELEVEN_VOICE_ID.")
        cost=len(str(p.get("text") or prompt))*_rate("KADR_FAL_VOICE_USD_PER_1000" if k=="fal_voice" else "KADR_ELEVEN_USD_PER_1000")/1000
        scope="tekst lektora i identyfikator głosu"
    return {"provider":k,"name":TABLE[k][1],"usd":round(cost,6),"scope":scope,"pricing":TABLE[k][3]}

def signature(stamp,op,p,inputs,offer):
    args={k:v for k,v in p.items() if k not in {"quote","consent"}}
    content=json.dumps([stamp,op,args,inputs,offer],sort_keys=True,ensure_ascii=False).encode()
    return hmac.new(SIGNING_KEY,content,hashlib.sha256).hexdigest()

def quote(op,p,inputs):
    offer=terms(op,p,inputs)
    stamp=f"{int(time.time())}.{secrets.token_hex(12)}"
    return {**offer,"key_present":bool(os.getenv(TABLE[p["provider"]][2])),
            "quote":stamp+"."+signature(stamp,op,p,inputs,offer)}

def authorize(op,p,inputs):
    offer=terms(op,p,inputs)
    if p.get("consent") is not True: raise ValueError("Zatwierdź wysłanie materiału i wycenę.")
    try: timestamp,nonce,mac=p.get("quote","").split("."); age=time.time()-int(timestamp)
    except (ValueError,AttributeError): raise ValueError("Pobierz wycenę.")
    if not 0<=age<=600 or not hmac.compare_digest(mac,signature(timestamp+"."+nonce,op,p,inputs,offer)):
        raise ValueError("Wycena wygasła lub zmieniono parametry.")
    if not os.getenv(TABLE[p["provider"]][2]): raise ValueError("Brak klucza API w ustawieniach serwera.")

def gpt_payload(p):
    _,n,_,_,_=director.layout(p)
    fn={"name":"create_storyboard","description":"Plan produkcji z podziałem na ujęcia",
        "parameters":director.schema(n)}
    return {"model":"gpt-4o","messages":director.messages(p),"tools":[{"type":"function","function":fn}],
            "tool_choice":{"type":"function","function":{"name":fn["name"]}},"max_completion_tokens":1500}

def request(url,payload,headers,limit=4_000_000,timeout=90):
    req=Request(url,data=json.dumps(payload).encode() if payload is not None else None,headers=headers)
    with urlopen(req,timeout=timeout) as response:
        data=response.read(limit+1)
    if len(data)>limit: raise ValueError("Odpowiedź dostawcy przekroczyła limit rozmiaru.")
    return data

def data_uri(path):
    src=Path(path)
    if src.stat().st_size>8_000_000: raise ValueError("Materiał chmurowy może mieć do 8 MB na plik.")
    return "data:"+(mimetypes.guess_type(src.name)[0] or "application/octet-stream")+";base64,"+base64.b64encode(src.read_bytes()).decode()

def fal_result(endpoint,params,headers,receipt):
    if receipt.is_file():
        task=json.loads(receipt.read_text(encoding="utf8"))
    else:
        # If a connection drops between payment and receipt, never submit twice.
        marker=receipt.with_suffix(".wyslano")
        try:
            with marker.open("x",encoding="utf8") as f:f.write(endpoint)
        except FileExistsError:raise RuntimeError("Niepewny status wysłania. Sprawdź historię dostawcy przed nowym zleceniem.")
        task=json.loads(request("https://queue.fal.run/"+endpoint,params,headers))
    for key in ("status_url","response_url"):
        if urlsplit(task[key]).netloc!="queue.fal.run" or urlsplit(task[key]).scheme!="https": raise ValueError("Nieprawidłowy adres odpowiedzi.")
    if not receipt.exists():
        partial=receipt.with_suffix(".tmp")
        partial.write_text(json.dumps({key:task[key] for key in ("request_id","status_url","response_url")}),encoding="utf8")
        os.replace(partial,receipt)
    for _ in range(360):
        status=json.loads(request(task["status_url"],None,headers)).get("status")
        if status=="COMPLETED": break
        if status not in {"IN_QUEUE","IN_PROGRESS"}: raise RuntimeError("Dostawca zakończył zadanie statusem "+str(status))
        time.sleep(5)
    else: raise TimeoutError("Sprawdź zadanie u dostawcy: "+str(task["request_id"]))
    return json.loads(request(task["response_url"],None,headers)),task["request_id"]

def download_file(url,path):
    if urlsplit(url).scheme!="https": raise ValueError("Nieprawidłowy adres pliku dostawcy.")
    temp=path.with_suffix(".part")
    temp.write_bytes(request(url,None,{},150_000_000))
    os.replace(temp,path)

def lip_chain(p,files,out,headers,progress):
    import subprocess
    import wave
    import imageio_ffmpeg
    ff=imageio_ffmpeg.get_ffmpeg_exe()
    def convert(args):
        r=subprocess.run([ff,"-nostdin","-v","error","-y",*map(str,args)],capture_output=True,timeout=90)
        if r.returncode:raise ValueError("Przygotowanie pliku nie powiodło się. "+r.stderr.decode(errors="replace")[-250:])
    audio=files.get("audio")
    ids=[]
    if not audio:
        voice,first_id=fal_result(FAL_MODELS["fal_voice"],{"text":p.get("text") or p["prompt"],"voice":os.getenv("KADR_FAL_VOICE","Rachel")},
                                  headers,out/"zlecenie-glosu.json")
        ids.append(first_id)
        audio=out/"lektor.mp3"
        if not audio.is_file():download_file(voice["audio"]["url"],audio)
    pcm=out/"dialog.wav"
    limit=int(p.get("seconds",15))
    convert(["-i",audio,"-t",limit+1,"-vn","-ar",16000,"-ac",1,pcm])
    with wave.open(str(pcm),"rb") as wav:length=wav.getnframes()/wav.getframerate()
    if not 0<length<=limit:raise ValueError(f"Dialog przekracza zaakceptowany limit {limit} s. Etap Sync nie został wysłany.")
    clip=out/"portret-wejsciowy.mp4"
    convert(["-loop","1","-i",files["image"],"-t",str(length),"-vf","scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2",
             "-r","25","-c:v","libx264","-pix_fmt","yuv420p",clip])
    progress(60,"Synchronizacja ust w zatwierdzonym limicie czasu")
    ans,remote_id=fal_result("fal-ai/sync-lipsync/v2",{"video_url":data_uri(clip),"audio_url":data_uri(pcm),"sync_mode":"cut_off"},
                             headers,out/"zlecenie-dostawcy.json")
    ids.append(remote_id)
    final=out/"awatar.mp4"
    download_file(ans["video"]["url"],final)
    return {"files":[final,pcm],"request_ids":ids}

def run(op,p,files,out,progress):
    k=p["provider"]
    info=terms(op,p,files)
    secret=os.environ[TABLE[k][2]]
    headers={"Content-Type":"application/json"}
    progress(10,"Wysyłanie zatwierdzonego zadania · "+info["name"])
    if k=="gpt":
        headers["Authorization"]="Bearer "+secret
        r=json.loads(request("https://api.openai.com/v1/chat/completions",gpt_payload(p),headers))
        call=r["choices"][0]["message"]["tool_calls"][0]["function"]
        if call["name"]!="create_storyboard": raise ValueError("Dostawca zwrócił nieznaną funkcję.")
        plan=director.complete(json.loads(call["arguments"]),p,"OpenAI GPT-4o")
        import cinema
        result=cinema.run("plan",{**p,"plan":plan},files,out,progress)
        result["usage"]=r.get("usage")
    elif k=="eleven":
        headers["xi-api-key"]=secret
        url="https://api.elevenlabs.io/v1/text-to-speech/"+os.environ["KADR_ELEVEN_VOICE_ID"]
        path=out/"lektor.mp3"
        path.write_bytes(request(url,{"text":p.get("text") or p["prompt"],"model_id":"eleven_multilingual_v2"},headers,32_000_000))
        result={"files":[path]}
    elif k=="sync":
        headers["Authorization"]="Key "+secret
        result=lip_chain(p,files,out,headers,progress)
    else:
        headers["Authorization"]="Key "+secret
        params={"prompt":p.get("prompt","")}
        if k in {"flux","fal_mask"}:
            params.update(image_size={"width":int(p.get("width",512)),"height":int(p.get("height",512))},
                          seed=int(p.get("seed",42)),num_images=1,output_format="png")
            if k=="fal_mask": params["strength"]=float(p.get("strength",.85))
        elif k=="kling":
            params.update(duration=str(int(p.get("seconds",5))),generate_audio=False)
            params["prompt"]+=". Camera: "+str(p.get("camera","static")).replace("_"," ")
            if not files:
                w,h=int(p.get("width",640)),int(p.get("height",360))
                params["aspect_ratio"]="1:1" if w==h else "9:16" if w<h else "16:9"
        elif k=="portrait": params={}
        elif k=="fal_voice":
            params={"text":p.get("text") or p["prompt"],"voice":os.getenv("KADR_FAL_VOICE","Rachel")}
        field_map={"kling":{"image":"start_image_url","last":"end_image_url"},"portrait":{"image":"image_url","video":"video_url"},
                   "fal_mask":{"image":"image_url","mask":"mask_url"}}
        for role,field in field_map.get(k,{}).items():
            if role in files:
                params[field]=data_uri(files[role])
        receipt=out/"zlecenie-dostawcy.json"
        endpoint=FAL_MODELS[k].replace("image-to-video","text-to-video") if k=="kling" and not files else FAL_MODELS[k]
        answer,remote_id=fal_result(endpoint,params,headers,receipt)
        record=answer["images"][0] if k in {"flux","fal_mask"} else answer["audio"] if k=="fal_voice" else answer["video"]
        path=out/("obraz.png" if k in {"flux","fal_mask"} else "lektor.mp3" if k=="fal_voice" else "film.mp4")
        download_file(record["url"],path)
        result={"files":[path,receipt],"request_id":remote_id}
    result.update(engine=info["name"],estimated_usd=info["usd"])
    return result
