"""Local studio HTTP API and durable, single-worker render queue."""
import argparse
import hashlib
import json
import mimetypes
import os
import re
import shutil
import sqlite3
import sys
import threading
import time
import traceback
import uuid
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
DEFAULT_DATA = Path("D:/KadrStudio") if Path("D:/").is_dir() else ROOT / "dane"
DATA = Path(os.environ.setdefault("KADR_DATA", str(DEFAULT_DATA))).resolve()
WAKE = threading.Event()
OPS = {"txt2img", "fusion", "style", "inpaint", "outpaint", "video", "motion",
       "avatar", "plan", "copilot", "voice", "narrate"}
ROLES = {"image", "reference", "mask", "last", "video", "audio", "music", "plan"}
EXT = {"image": {".png", ".jpeg", ".jpg", ".webp", ".bmp"},
       "audio": {".wav", ".mp3", ".ogg", ".flac", ".m4a", ".aac"},
       "video": {".mp4", ".mov", ".webm", ".mkv", ".avi"}, "plan": {".json"}}
KINDS = {"reference": "image", "mask": "image", "last": "image", "music": "audio"}
SAFE_PARAMS = set("""prompt text seed width height steps strength camera seconds scenes fps
 backend video_engine plan voice music_volume subtitles planner provider quote consent
 master_prompt revision shot_index expand margin negative_prompt reference_weight style_strength
 image_backend music_brief previews mix expand_percent language soundtrack""".split())

def db():
    conn = sqlite3.connect(DATA / "studio.sqlite", timeout=20)
    conn.row_factory = sqlite3.Row
    return conn

def write(sql, args=()):
    with closing(db()) as c, c:
        return c.execute(sql, args).rowcount

def rows(sql, args=()):
    with closing(db()) as c:
        return [dict(row) for row in c.execute(sql, args)]

def init():
    for part in ("assets", "jobs"):
        (DATA / part).mkdir(parents=True, exist_ok=True)
    with closing(db()) as c, c:
        c.execute("PRAGMA journal_mode=WAL")
        c.executescript("""
        CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, name TEXT, ext TEXT, kind TEXT, size INTEGER);
        CREATE TABLE IF NOT EXISTS archives(id TEXT PRIMARY KEY, status TEXT, note TEXT);
        CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, req TEXT UNIQUE, op TEXT, params TEXT, inputs TEXT,
        status TEXT, percent INTEGER, note TEXT, created REAL, updated REAL, result TEXT, error TEXT);
        """)
        c.execute("UPDATE jobs SET status='interrupted',note='Proces zakończył się przed zapisem wyniku.',updated=? WHERE status='running'", (time.time(),))

JOB_SQL = "SELECT jobs.*,archives.status AS archive_status,archives.note AS archive_note FROM jobs LEFT JOIN archives ON archives.id=jobs.id "
def decode_job(row):
    for field in ("params", "inputs", "result"):
        row[field] = json.loads(row[field]) if row[field] else {}
    row["can_resume"]=(row["status"] in {"interrupted","error"} and (DATA/"jobs"/row["id"]/"zlecenie-dostawcy.json").is_file())
    archive_status,note=row.pop("archive_status"),row.pop("archive_note")
    row["archive"]={"status":archive_status,"note":note} if archive_status else None
    return row

def get_job(key):
    result=rows(JOB_SQL+"WHERE jobs.id=?",(key,))
    if not result: raise KeyError("Brak zadania.")
    return decode_job(result[0])

def asset_paths(inputs):
    result = {}
    if not isinstance(inputs, dict) or not set(inputs) <= ROLES:
        raise ValueError("Niepoprawna lista materiałów.")
    for role, key in inputs.items():
        matches = rows("SELECT * FROM assets WHERE id=?", (key,))
        kind = KINDS.get(role, role)
        if not matches or matches[0]["kind"] != kind:
            raise ValueError(f"Brak właściwego materiału w polu {role}.")
        asset = DATA / "assets" / (key + matches[0]["ext"])
        if not asset.is_file():
            raise ValueError("Brakuje zapisanego pliku wejściowego.")
        result[role] = str(asset)
    return result

def create_job(body):
    op, params, inputs = body.get("op"), body.get("params", {}), body.get("inputs", {})
    if op not in OPS or not isinstance(params, dict) or not set(params) <= SAFE_PARAMS:
        raise ValueError("Nieznana operacja lub parametry.")
    request_id = str(uuid.UUID(body["request_id"])) if body.get("request_id") else str(uuid.uuid4())
    if params.get("provider","local") != "local":
        request_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "kadr-quote:"+str(params.get("quote",""))))
    known = rows("SELECT id,op,params,inputs FROM jobs WHERE req=?", (request_id,))
    if known:
        old = known[0]
        if old["op"] != op or json.loads(old["params"]) != params or json.loads(old["inputs"]) != inputs:
            raise ValueError("Identyfikator już opisuje inne zadanie.")
        return old["id"]
    asset_paths(inputs)
    required = {"fusion": ("image", "reference"), "style": ("image",), "inpaint": ("image", "mask"),
                "outpaint": ("image",), "motion": ("image", "video"), "avatar": ("image",),"narrate":("video",)}
    if any(role not in inputs for role in required.get(op, ())):
        raise ValueError("Dodaj wymagane materiały źródłowe.")
    if params.get("provider", "local") != "local":
        import cloud
        cloud.authorize(op, params, inputs)
    key, now = uuid.uuid4().hex, time.time()
    with closing(db()) as c, c:
        c.execute("INSERT OR IGNORE INTO jobs VALUES (?,?,?,?,?,'queued',0,'W kolejce',?,?,NULL,NULL)",
                  (key, request_id, op, json.dumps(params), json.dumps(inputs), now, now))
        existing = c.execute("SELECT * FROM jobs WHERE req=?", (request_id,)).fetchone()
        if existing["op"] != op or json.loads(existing["params"]) != params or json.loads(existing["inputs"]) != inputs:
            raise ValueError("Identyfikator już opisuje inne zadanie.")
        key = existing["id"]
    WAKE.set()
    return key

def execute(key):
    job = get_job(key)
    op, p, files = job["op"], job["params"].copy(), asset_paths(job["inputs"])
    out = DATA / "jobs" / key
    out.mkdir(exist_ok=True)
    def progress(percent, message):
        write("UPDATE jobs SET percent=?,note=?,updated=? WHERE id=?", (max(0,min(99,int(percent))), str(message)[:450], time.time(),key))
    if p.get("provider", "local") != "local":
        import cloud
        result = cloud.run(op, p, files, out, progress)
    elif op in {"plan", "copilot", "video"}:
        import cinema
        if op in {"plan", "copilot"} and not p.get("plan") and "plan" not in files:
            import director
            p["plan"] = director.build(p, files, progress)
        result = cinema.run(op, p, files, out, progress)
    elif op in {"avatar", "motion", "voice", "narrate"}:
        import performance
        if op == "voice":
            performance.speak(p.get("text") or p.get("prompt", ""), out / "lektor.wav")
            result = {"files": [out / "lektor.wav"], "engine": "Piper · polski lektor"}
        elif op=="narrate":
            import narration
            result=narration.mix(p,files,out,progress)
        else:
            result = performance.run(op, p, files, out, progress)
    else:
        import images_engine
        result = images_engine.run(op, p, files, out, progress)
        if op in {"txt2img","style","fusion"} and p.get("width") and p.get("height"):
            from PIL import Image,ImageOps
            w,h=int(p["width"]),int(p["height"])
            if min(w,h)<64 or max(w,h)>2048: raise ValueError("Dozwolony wymiar kadru to 64–2048 px.")
            dest=Path(result["files"][0])
            with Image.open(dest) as im: framed=ImageOps.fit(im,(w,h),Image.Resampling.LANCZOS)
            framed.save(dest)
            result.update(width=w,height=h,framing="Przycięcie po generacji w natywnym kadrze modelu")
    paths = []
    for file in result["files"]:
        path = Path(file).resolve()
        if not path.is_relative_to(out) or not path.is_file() or path.stat().st_size == 0:
            raise RuntimeError("Silnik nie zapisał kompletnego pliku wyjściowego.")
        paths.append(path.relative_to(out).as_posix())
    if not paths:
        raise RuntimeError("Silnik nie zwrócił pliku.")
    result["files"] = paths
    manifest = {"zadanie":key,"operacja":op,"ustawienia":p,"materialy":job["inputs"],"wynik":result}
    (out / "produkcja.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    result["files"] = [*paths,"produkcja.json"]
    write("UPDATE jobs SET status='done',percent=100,note='Gotowe',updated=?,result=? WHERE id=?",
          (time.time(), json.dumps(result, ensure_ascii=False, default=str), key))

def worker():
    while True:
        WAKE.clear()
        waiting = rows("SELECT id FROM jobs WHERE status='queued' ORDER BY created LIMIT 1")
        if not waiting:
            WAKE.wait(2)
            continue
        key = waiting[0]["id"]
        if not write("UPDATE jobs SET status='running',note='Przygotowanie',updated=? WHERE id=? AND status='queued'", (time.time(),key)):
            continue
        try:
            execute(key)
        except Exception as exc:
            traceback.print_exc()
            write("UPDATE jobs SET status='error',note='Zatrzymane',error=?,updated=? WHERE id=?",
                  (str(exc)[:1600] or type(exc).__name__,time.time(),key))

class Handler(BaseHTTPRequestHandler):
    def reply(self, obj, status=200):
        data = json.dumps(obj, ensure_ascii=False, default=str).encode()
        self.send_response(status)
        self.send_header("Content-Type","application/json; charset=utf-8")
        self.send_header("Content-Length",str(len(data)))
        self.send_header("Cache-Control","no-store")
        self.end_headers()
        self.wfile.write(data)

    def headers_local(self):
        hosts = {f"127.0.0.1:{self.server.server_port}",f"localhost:{self.server.server_port}"}
        return self.headers.get("Host") in hosts and (not self.headers.get("Origin") or self.headers["Origin"] in {"http://"+h for h in hosts})

    def sendfile(self, file):
        if not file.is_file():
            raise KeyError("Brak pliku.")
        size = file.stat().st_size
        start, end, status = 0, size - 1, 200
        if requested := self.headers.get("Range"):
            match = re.fullmatch(r"bytes=(\d+)-(\d*)", requested)
            if match:
                start = int(match[1])
                end = min(int(match[2]),end) if match[2] else end
                if start > end:
                    self.send_error(416)
                    return
                status = 206
        self.send_response(status)
        self.send_header("Content-Type", mimetypes.guess_type(file.name)[0] or "application/octet-stream")
        self.send_header("X-Content-Type-Options","nosniff")
        self.send_header("Accept-Ranges","bytes")
        self.send_header("Content-Length",str(end-start+1))
        if status == 206:
            self.send_header("Content-Range",f"bytes {start}-{end}/{size}")
        self.end_headers()
        with file.open("rb") as src:
            src.seek(start)
            left = end-start+1
            while left > 0:
                chunk = src.read(min(131072,left))
                if not chunk: break
                self.wfile.write(chunk)
                left -= len(chunk)

    def upload(self, kind):
        name = Path(unquote(self.headers.get("X-Filename", "plik"))).name[:200]
        ext = Path(name).suffix.lower()
        if ext not in EXT.get(kind, {}):
            raise ValueError("Format pliku nie jest obsługiwany.")
        size = int(self.headers.get("Content-Length",0))
        limit = (1 if kind == "plan" else 32 if kind == "image" else 150) * 1024**2
        if not 0 < size <= limit:
            raise ValueError(f"Plik musi mieć od 1 B do {limit//1024**2} MB.")
        temp = DATA / "assets" / (uuid.uuid4().hex + ".part")
        digest = hashlib.sha256()
        digest.update(ext.encode())
        try:
            with temp.open("xb") as dst:
                left = size
                while left:
                    chunk = self.rfile.read(min(131072,left))
                    if not chunk: raise ValueError("Przesyłanie przerwane.")
                    dst.write(chunk)
                    digest.update(chunk)
                    left -= len(chunk)
            if kind == "image":
                from PIL import Image
                with Image.open(temp) as im:
                    if im.width*im.height > 32_000_000: raise ValueError("Maksymalny obraz to 32 megapiksele.")
                    im.verify()
            if kind == "plan": json.loads(temp.read_text(encoding="utf-8-sig"))
            key = digest.hexdigest()
            dest = DATA / "assets" / (key + ext)
            if not dest.exists(): os.replace(temp, dest)
            write("INSERT OR IGNORE INTO assets VALUES (?,?,?,?,?)",(key,name,ext,kind,size))
            self.reply({"id":key,"name":name},201)
        finally:
            temp.unlink(missing_ok=True)

    def handle_api(self, post=False):
        if not self.headers_local():
            self.reply({"error":"Wymagane połączenie lokalne."},403)
            return
        path = unquote(urlsplit(self.path).path)
        if post:
            if self.headers.get("X-Kadr-Request") != "studio":
                self.reply({"error":"Brak nagłówka żądania lokalnego."},403)
                return
            if path.startswith("/api/upload/"):
                return self.upload(path.rsplit("/",1)[1])
            length = int(self.headers.get("Content-Length",0))
            if not 0 < length <= 1024**2:
                raise ValueError("Niepoprawny rozmiar żądania.")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body,dict): raise ValueError("Oczekiwano obiektu.")
            if path == "/api/jobs":
                return self.reply(get_job(create_job(body)),202)
            if path == "/api/quote":
                import cloud
                return self.reply(cloud.quote(body["op"],body.get("params",{}),body.get("inputs",{})))
            if path == "/api/archive":
                import archive
                return self.reply(archive.prepare(sys.modules[__name__],body),202)
            if path == "/api/revise":
                import director
                return self.reply(director.revise(body["plan"],body["instruction"]))
            if match := re.fullmatch(r"/api/jobs/([a-f0-9]{32})/(retry|resume|cancel)",path):
                old = get_job(match[1])
                if match[2]=="resume":
                    if not old["can_resume"] or not write("UPDATE jobs SET status='queued',note='Wznawianie odbioru',error=NULL,updated=? WHERE id=? AND status IN ('error','interrupted')",(time.time(),match[1])):
                        raise ValueError("Brak zlecenia z zapisanym identyfikatorem dostawcy.")
                    WAKE.set()
                    return self.reply(get_job(match[1]),202)
                if match[2] == "cancel":
                    if not write("UPDATE jobs SET status='canceled',note='Anulowano',updated=? WHERE id=? AND status='queued'", (time.time(),match[1])):
                        raise ValueError("Anulować można zadanie oczekujące.")
                    return self.reply(get_job(match[1]))
                if old["params"].get("provider","local") != "local":
                    raise ValueError("Sprawdź rozliczenie u dostawcy i utwórz nowe zadanie z aktualną wyceną.")
                if old["status"] not in {"error","interrupted","canceled"}:
                    raise ValueError("Ponowienie dostępne po błędzie lub przerwaniu.")
                return self.reply(get_job(create_job({"op":old["op"],"params":old["params"],"inputs":old["inputs"],"request_id":body.get("request_id")})),202)
        else:
            if path == "/api/jobs":
                return self.reply([decode_job(v) for v in rows(JOB_SQL+"ORDER BY jobs.created DESC LIMIT 100")])
            if match := re.fullmatch(r"/api/jobs/([a-f0-9]{32})",path):
                return self.reply(get_job(match[1]))
            if path == "/api/status":
                import cloud
                evidence = ROOT / "verification.json"
                return self.reply({"data":str(DATA),"free_gb":round(shutil.disk_usage(DATA).free/1e9),
                                   "providers":cloud.providers(),"verification":json.loads(evidence.read_text(encoding="utf8")) if evidence.exists() else {}})
            if match := re.fullmatch(r"/media/([a-f0-9]{32})/(.+)",path):
                job = get_job(match[1])
                if match[2] not in job["result"].get("files",[]): raise KeyError("Brak wyniku.")
                return self.sendfile(DATA / "jobs" / match[1] / match[2])
            if path == "/cover.jpg":
                cover = DATA / "ui" / "cover.jpg"
                if cover.is_file(): return self.sendfile(cover)
                self.send_response(204)
                self.end_headers()
                return
            if path in {"/","/style.css","/studio.js"}:
                return self.sendfile(ROOT / "ui" / ("index.html" if path == "/" else path[1:]))
        raise KeyError("Brak zasobu.")

    def dispatch(self, post):
        try:
            self.handle_api(post)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except KeyError as exc:
            self.reply({"error":str(exc)},404)
        except (ValueError, OSError, TypeError) as exc:
            self.reply({"error":str(exc)},400)
        except Exception as exc:
            traceback.print_exc()
            self.reply({"error":str(exc)},500)

    def do_GET(self): self.dispatch(False)
    def do_POST(self): self.dispatch(True)
    def log_message(self, *args): pass

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--port",type=int,default=7876)
    args=parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1",args.port),Handler)
    # Lock the library even if another instance selects a different port.
    import msvcrt
    DATA.mkdir(parents=True,exist_ok=True)
    lock = (DATA / "studio.lock").open("a+b")
    lock.seek(0)
    try: msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError: raise SystemExit("Ta biblioteka jest już otwarta w innym procesie.")
    init()
    threading.Thread(target=worker,daemon=True).start()
    import archive
    threading.Thread(target=archive.worker,args=(sys.modules[__name__],),daemon=True).start()
    print(f"Kadr Studio · http://127.0.0.1:{args.port}",flush=True)
    server.serve_forever()

if __name__ == "__main__":
    main()
