"""An explicitly requested private copy of a completed job's primary file."""
import json
import mimetypes
import os
import re
import time
from urllib.parse import quote,urlsplit
from urllib.request import Request,urlopen

def settings():
    url=os.getenv("KADR_SUPABASE_URL","").rstrip("/")
    bucket=os.getenv("KADR_SUPABASE_PRIVATE_BUCKET","")
    key=os.getenv("KADR_SUPABASE_SERVICE_ROLE","")
    if not (url and bucket and key): raise ValueError("Ustaw prywatny bucket Supabase i klucz po stronie serwera.")
    loc=urlsplit(url)
    if (loc.scheme!="https" and not (loc.scheme=="http" and loc.hostname in ("127.0.0.1","localhost"))) or loc.username or not re.fullmatch(r"[\w.-]{1,100}",bucket):
        raise ValueError("Niepoprawna konfiguracja prywatnej kopii.")
    return url+"/storage/v1",bucket,{"Authorization":"Bearer "+key,"apikey":key}

def prepare(server,body):
    if body.get("confirm") is not True: raise ValueError("Potwierdź wysłanie głównego pliku do Supabase.")
    key=body["id"]
    server.get_job(key)
    settings()
    server.write("INSERT INTO archives VALUES (?,'waiting','Oczekiwanie na plik') ON CONFLICT(id) DO UPDATE SET status='waiting',note='Ponowienie kopii' WHERE archives.status='error'",(key,))
    return {"id":key,"archive":server.get_job(key)["archive"]}

def store(server,key):
    base,bucket,headers=settings()
    job=server.get_job(key)
    name=job["result"]["files"][0]
    src=server.DATA/"jobs"/key/name
    if src.stat().st_size>50*1024**2: raise ValueError("Automatyczna kopia obsługuje pliki do 50 MB.")
    with urlopen(Request(base+"/bucket/"+quote(bucket,safe=""),headers=headers),timeout=20) as r:
        if json.load(r).get("public") is not False: raise ValueError("Wybierz prywatny bucket.")
    obj="kadr-studio/"+key+"/"+name
    headers.update({"Content-Type":mimetypes.guess_type(name)[0] or "application/octet-stream","x-upsert":"true"})
    with src.open("rb") as data:
        headers["Content-Length"]=str(src.stat().st_size)
        req=Request(base+"/object/"+quote(bucket,safe="")+"/"+quote(obj),data=data,method="POST",headers=headers)
        with urlopen(req,timeout=120) as r:r.read(1000)
    return obj

def worker(server):
    while True:
        for row in server.rows("SELECT a.id,j.status FROM archives a JOIN jobs j ON j.id=a.id WHERE a.status='waiting'"):
            key=row["id"]
            if row["status"] in {"running","queued"}: continue
            if row["status"]!="done":
                server.write("UPDATE archives SET status='error',note='Zadanie nie ukończyło produkcji.' WHERE id=?",(key,))
                continue
            try:
                location=store(server,key)
                server.write("UPDATE archives SET status='done',note=? WHERE id=?",(location,key))
            except Exception as exc:
                server.write("UPDATE archives SET status='error',note=? WHERE id=?",(str(exc)[:300],key))
        time.sleep(2)
