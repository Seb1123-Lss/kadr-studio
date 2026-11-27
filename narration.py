import subprocess
from pathlib import Path
import imageio_ffmpeg
from performance import speak

def mix(p,files,out,progress):
    source=files["video"]
    voice=files.get("audio")
    if not voice:
        voice=out/"lektor.wav"
        progress(15,"Nagrywanie lektora po polsku")
        speak(p.get("text") or p.get("prompt",""),voice)
    ff=imageio_ffmpeg.get_ffmpeg_exe()
    probe=subprocess.run([ff,"-hide_banner","-i",source],capture_output=True,timeout=30)
    info=probe.stderr.decode(errors="replace")
    if "Video:" not in info: raise ValueError("Plik źródłowy nie zawiera wideo.")
    target=out/"film-z-lektorem.mp4"
    progress(65,"Miks lektora ze ścieżką filmu")
    filt="[1:a]apad[voice]"
    if "Audio:" in info:
        filt+=";[0:a]volume=0.28[bed];[bed][voice]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.94[mix]"
    else: filt+=";[voice]anull[mix]"
    result=subprocess.run([ff,"-y","-v","error","-i",source,"-i",str(voice),"-filter_complex",filt,"-map","0:v:0","-map","[mix]",
                           "-c:v","libx264","-preset","veryfast","-pix_fmt","yuv420p","-c:a","aac","-shortest","-movflags","+faststart",str(target)],
                          capture_output=True,timeout=600)
    if result.returncode: raise ValueError("Błąd montażu lektora. "+result.stderr.decode(errors="replace")[-400:])
    return {"engine":"Miks FFmpeg · nagranie użytkownika" if files.get("audio") else "Piper PL + miks FFmpeg",
            "files":[target]+([] if files.get("audio") else [Path(voice)])}
