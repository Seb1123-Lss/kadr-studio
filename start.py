"""Start the loopback services using installed runtimes. No implicit installation."""
import argparse
import json
import os
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from urllib.request import urlopen

ROOT=Path(__file__).resolve().parent
DATA=Path(os.getenv("KADR_DATA","D:/KadrStudio"))
CORE="http://127.0.0.1:7876"
WEB="http://127.0.0.1:7877"
def ready(url):
    try:
        with urlopen(url,timeout=2) as r:return r.status==200
    except OSError:return False

def start_core():
    if ready(CORE+"/api/status"):return
    DATA.mkdir(parents=True,exist_ok=True)
    logs=DATA/"logs"
    logs.mkdir(exist_ok=True)
    with (logs/"studio.log").open("ab") as log:
        process=subprocess.Popen([sys.executable,"-B","-X","utf8","-u",str(ROOT/"server.py")],cwd=ROOT,
                                 stdin=subprocess.DEVNULL,stdout=log,stderr=log,creationflags=subprocess.CREATE_NO_WINDOW)
    for _ in range(50):
        if ready(CORE+"/api/status"):return
        if process.poll() is not None:break
        time.sleep(.3)
    raise SystemExit("Nie udało się uruchomić studia. Szczegóły: "+str(logs/"studio.log"))

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--core-only",action="store_true")
    p.add_argument("--no-browser",action="store_true")
    opts=p.parse_args()
    start_core()
    url=CORE
    if not opts.core_only:
        if not ready(WEB):
            scripts=[ROOT/"web/start-web.ps1",ROOT/"start-web.ps1"]
            script=next((f for f in scripts if f.is_file()),None)
            if script:
                subprocess.Popen(["powershell.exe","-NoProfile","-ExecutionPolicy","Bypass","-File",str(script)],cwd=script.parent,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
                for _ in range(45):
                    if ready(WEB):break
                    time.sleep(.5)
        if ready(WEB):url=WEB
    print(url,flush=True)
    if not opts.no_browser:webbrowser.open(url)

if __name__=="__main__":main()
