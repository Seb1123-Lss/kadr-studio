"""Intent, Polish storyboard and non-destructive single-shot revisions."""
import copy
import json
import math
import os
import re
import secrets
import socket
import subprocess
import time
from pathlib import Path
from urllib.request import Request, urlopen

CAMERAS = ["static", "zoom_in", "pan_right", "zoom_out", "pan_left"]
SYSTEM = """Jesteś reżyserem i routerem narzędzi. Rozpoznaj zamiar i zaprojektuj konkretne ujęcia w kolejności. Zachowaj ten sam produkt lub postać. Każde ujęcie ma inny cel. Prompty wizualne pisz po angielsku (obraz, czynność, światło). Tekst lektora i muzykę napisz po polsku. Lektor: kilka naturalnych słów na scenę. Zwróć obiekt zgodny ze schematem."""

def layout(p):
    brief = str(p.get("prompt","")).strip()
    if not brief or len(brief) > 3500: raise ValueError("Brief powinien mieć od 1 do 3500 znaków.")
    total = re.search(r"(?<!\d)(\d{1,3})\s*[-– ]?\s*(?:sekund|sek\b|s\b)",brief,re.I)
    clip_count = re.search(r"(\d+)\s*(?:uję[ćc]|scen)",brief,re.I)
    n = int(p.get("scenes") or (clip_count[1] if clip_count else max(1,min(8,round(int(total[1])/5))) if total else 3))
    if not 1 <= n <= 8: raise ValueError("Plan obsługuje od 1 do 8 ujęć.")
    seconds = float(p.get("seconds") or (int(total[1])/n if total else 4))
    if not 1 <= seconds <= 12 or not math.isfinite(seconds): raise ValueError("Czas ujęcia musi wynosić od 1 do 12 sekund.")
    vertical = bool(re.search("tiktok|reels|pionow|shorts",brief,re.I))
    return brief, n, seconds, int(p.get("width") or (360 if vertical else 640)), int(p.get("height") or (640 if vertical else 360))

def schema(n):
    string = {"type":"string","minLength":2,"maxLength":85}
    def obj(props):
        return {"type":"object","properties":props,"required":list(props),"additionalProperties":False}
    shot = obj({"prompt":string,"narration":string,"camera":{"type":"string","enum":CAMERAS}})
    return obj({"intent":{"type":"string","enum":["reklama","opowieść","teledysk","instruktaż","film"]},
                "title":string,"master_prompt":string,"music_brief":string,
                "shots":{"type":"array","minItems":n,"maxItems":n,"items":shot}})

def messages(p):
    b,n,s,_,_=layout(p)
    return [{"role":"system","content":SYSTEM},{"role":"user","content":f"{b}\nLiczba ujęć: {n}. Czas jednego: {s:g} s."}]

def complete(raw,p,engine):
    brief,n,seconds,width,height = layout(p)
    shots = raw.get("shots")
    if not isinstance(shots,list) or len(shots)!=n: raise ValueError("Plan ma błędną liczbę ujęć.")
    result = {"version":1,"title":str(raw["title"])[:180],"intent":str(raw["intent"]),
              "master_prompt":str(raw["master_prompt"]).strip()[:1200],"music_brief":str(raw["music_brief"])[:500],
              "brief":brief,"planner":engine,"width":width,"height":height,"fps":24,"shots":[]}
    for i, shot in enumerate(shots):
        if not isinstance(shot,dict) or not str(shot.get("prompt","")).strip(): raise ValueError("Brak opisu ujęcia.")
        result["shots"].append({"prompt":str(shot["prompt"]).strip()[:1200],"narration":str(shot.get("narration","")).strip()[:240],
                                "seconds":round((i+1)*seconds)-round(i*seconds),"camera":shot.get("camera") if shot.get("camera") in CAMERAS else "static","source":"generate"})
    return result

def editorial_check(plan,p):
    brief=plan["brief"]
    rows=plan["shots"]
    repeated=len(set(s["prompt"].strip().casefold() for s in rows)) < len(rows)
    mismatch=bool(re.search("reklam",brief,re.I)) and plan["intent"]!="reklama"
    weak=len(plan["master_prompt"].split())<3 or any(len(s["narration"].split())>3*s["seconds"] for s in rows)
    if not (weak or repeated or mismatch): return plan
    revised=rules(p)
    revised["planner"]=plan["planner"]+" + redakcja regułowa"
    revised["planner_note"]="Plan modelu przeszedł korektę zgodności formatu, długości narracji i zróżnicowania ujęć."
    return revised

def find_runtime():
    root = Path.home()/".lmstudio/extensions/backends"
    bins = sorted(root.glob("llama.cpp-win-x86_64-avx2-*/llama-server.exe"), reverse=True)
    models = list(Path("D:/LumaForge/lmstudio-models").glob("**/*0.5b*q4_k_m.gguf"))
    exe = Path(os.environ.get("KADR_LLAMA_EXE") or (bins[0] if bins else "brak"))
    model = Path(os.environ.get("KADR_LLM_MODEL") or (models[0] if models else "brak"))
    if not exe.is_file() or not model.is_file(): raise ValueError("Nie znaleziono lokalnego llama.cpp lub modelu GGUF. Wybierz plan regułowy.")
    return exe,model

def local_story(p):
    exe,model = find_runtime()
    token = secrets.token_hex(16)
    with socket.socket() as s:
        s.bind(("127.0.0.1",0))
        port=s.getsockname()[1]
    base=f"http://127.0.0.1:{port}"
    headers={"Content-Type":"application/json","Authorization":"Bearer "+token}
    proc=subprocess.Popen([str(exe),"-m",str(model),"--host","127.0.0.1","--port",str(port),"-ngl","0","-t","2",
                           "-c","4096","-np","1","--api-key",token],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                           creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    try:
        for _ in range(160):
            if proc.poll() is not None: raise RuntimeError("Lokalny model nie uruchomił się.")
            try:
                with urlopen(Request(base+"/health",headers=headers),timeout=.7) as r:
                    if r.status==200: break
            except OSError: time.sleep(.4)
        else: raise RuntimeError("Przekroczono czas rozruchu modelu planowania.")
        _,n,_,_,_=layout(p)
        payload={"model":model.stem,"messages":messages(p),"temperature":0.2,"seed":int(p.get("seed",42)), "max_tokens":min(2700,350+230*n),
                 "response_format":{"type":"json_schema","json_schema":{"name":"storyboard","schema":schema(n)}}}
        req=Request(base+"/v1/chat/completions",data=json.dumps(payload).encode(),headers=headers)
        with urlopen(req,timeout=240) as r: answer=json.load(r)["choices"][0]["message"]["content"]
        return editorial_check(complete(json.loads(answer),p,"llama.cpp CPU · "+model.stem),p)
    finally:
        proc.terminate()
        try: proc.wait(timeout=6)
        except subprocess.TimeoutExpired: proc.kill(); proc.wait()

def rules(p):
    brief,n,_,_,_=layout(p)
    phrases=[s.strip(" .") for s in re.split(r"[.!?;\n]+",brief) if s.strip()]
    shoes=bool(re.search(r"but[óya]|sneaker|obuw",brief,re.I))
    subject="pair of matching athletic running shoes, clean product photography" if shoes else phrases[0]
    angles=["wide establishing shot", "macro texture detail", "hero product close-up", "low angle", "overhead view"]
    lines=["Złap swój rytm.","Poczuj lekkość każdego kroku.","Ruszaj po swojemu."]
    shoes_shots=["low front three-quarter angle, shoe on a starting line, hard morning sidelight",
                 "side view of the same shoe on an athletics track, tactile mesh and rubber, raking light",
                 "hero shot of the same shoe, clean dark studio background, subtle rim light"]
    shots=[{"prompt":f"{subject}, {shoes_shots[i%3] if shoes else angles[i%len(angles)]+', '+phrases[min(i,len(phrases)-1)]}",
            "narration":lines[i%3] if shoes else phrases[i] if i<len(phrases) else "",
            "camera":CAMERAS[(i+1)%len(CAMERAS)]} for i in range(n)]
    ad=bool(re.search("reklam|promo|produkt|kampani",brief,re.I))
    return complete({"title":"Złap swój rytm" if shoes and ad else phrases[0][:80],"intent":"reklama" if ad else "film","master_prompt":subject,
                     "music_brief":"Rytmiczny podkład z krótkim akcentem na końcu." if ad else "Spokojny podkład pod narrację.",
                     "shots":shots},p,"Lokalne reguły montażowe")

def build(p,files,progress):
    planner=p.get("planner","auto")
    progress(2,"Analiza briefu i przygotowanie scenopisu")
    if planner=="rules": return rules(p)
    try: return local_story(p)
    except (ValueError,OSError,RuntimeError,KeyError,IndexError) as exc:
        if planner!="auto": raise
        plan=rules(p)
        plan["planner_note"]="Użyto reguł montażowych. Powód: "+str(exc)
        return plan

def revise(plan,instruction):
    plan=copy.deepcopy(plan)
    text=str(instruction).strip()
    if len(text)>800: raise ValueError("Skróć polecenie zmiany do 800 znaków.")
    match=re.search(r"(?:scen\w*|ujęci\w*)\s*(?:nr\.?\s*)?(\d+)|(\d+)\.?\s*(?:scen\w*|ujęci\w*)",text,re.I)
    if not match: raise ValueError("Podaj numer, np. „Zmień tło w 2. scenie na las”.")
    idx=int(match[1] or match[2])-1
    if not 0 <= idx < len(plan["shots"]): raise ValueError("Ten numer ujęcia nie istnieje.")
    shot=plan["shots"][idx]
    if re.search(r"lektor|narrac|kwesti",text,re.I):
        replacement=re.split(r"\s+na\s+|[„\":]",text,maxsplit=1,flags=re.I)
        if len(replacement)<2: raise ValueError("Podaj nowy tekst lektora po słowie „na”.")
        shot["narration"]=replacement[1].strip(' ”".')
    else:
        shot["revision"]=text
        shot["source"]="generate"
    return {"plan":plan,"shot_index":idx+1}
