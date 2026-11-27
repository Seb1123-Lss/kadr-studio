"use client";

import {useMemo, useRef, useState} from "react";
import {Player, type PlayerRef} from "@remotion/player";
import {AbsoluteFill, Html5Audio, Html5Video, Sequence} from "remotion";
import "./timeline-player.css";

type Shot = {
  seconds: number; prompt?: string; narration?: string; revision?: string;
  camera?: string; source?: string; framing?: string; video_engine?: string; seed?: number; preview_file?: string; clip_key?: string;
};
type Plan = {
  width: number; height: number; fps?: number; shots: Shot[];
  audio_tracks?: string[]; subtitles?: boolean;
};
type PlayerProps = {
  plan: Plan; jobId?: string | null; files?: string[]; renderedPlan?: Plan;
};
type Clip = {from: number; frames: number; src: string | null; caption: string; index: number};
type CompositionProps = {
  clips: Clip[]; finalSrc: string | null; finalMode: boolean; sound: boolean; captions: boolean;
};

const videoStyle = {width:"100%",height:"100%",objectFit:"contain" as const};
function TimelineComposition({clips,finalSrc,finalMode,sound,captions}: CompositionProps) {
  return <AbsoluteFill style={{background:"#111714",color:"white"}}>
    {finalMode && finalSrc && <Html5Video src={finalSrc} muted={!sound} style={videoStyle}/>}
    {!finalMode && finalSrc && sound && <Html5Audio src={finalSrc}/>}
    {clips.map(clip => <Sequence key={clip.index} name={`Ujęcie ${clip.index+1}`} from={clip.from} durationInFrames={clip.frames}>
      {!finalMode && (clip.src
        ? <Html5Video src={clip.src} muted style={videoStyle}/>
        : <AbsoluteFill style={{alignItems:"center",justifyContent:"center",padding:"8%",textAlign:"center",fontSize:22}}>
            Ujęcie {clip.index+1} · oczekuje na podgląd
          </AbsoluteFill>)}
      {captions && clip.caption && <AbsoluteFill style={{alignItems:"center",justifyContent:"flex-end",padding:"0 6% 9%"}}>
        <span style={{fontFamily:"system-ui",fontSize:"clamp(14px, 3.8cqw, 58px)",lineHeight:1.2,
          maxWidth:"92%",textAlign:"center",background:"rgba(10,15,12,.8)",padding:"1.2% 2.4%",borderRadius:4}}>
          {clip.caption}
        </span>
      </AbsoluteFill>}
    </Sequence>)}
  </AbsoluteFill>;
}

function samePixels(shot: Shot, saved?: Shot) {
  return !!saved && ["prompt","camera","revision","seconds","source","framing","video_engine","seed","clip_key"].every(
    key => shot[key as keyof Shot] === saved[key as keyof Shot]
  );
}
function urlFor(job: string, file: string) {
  return "/api/core/media/" + encodeURIComponent(job) + "/" + file.split("/").map(encodeURIComponent).join("/");
}

export default function TimelinePlayer({plan, jobId, files=[], renderedPlan}: PlayerProps) {
  const ref = useRef<PlayerRef>(null);
  const [finalMode,setFinalMode] = useState(false);
  const [sound,setSound] = useState(true);
  const [captions,setCaptions] = useState(true);
  const fps = Math.max(1,Math.min(120,Number(plan.fps) || 24));
  const clips = useMemo(() => {
    let from = 0;
    return plan.shots.map((shot,index) => {
      const saved = renderedPlan?.shots[index];
      const name = saved?.preview_file || `ujecie-${String(index+1).padStart(2,"0")}.mp4`;
      const frames = Math.max(1,Math.round(Number(shot.seconds)*fps) || 1);
      const src = jobId && files.includes(name) && samePixels(shot,saved) ? urlFor(jobId,name) : null;
      const clip: Clip = {from, frames, src, caption:shot.narration || "", index};
      from += frames;
      return clip;
    });
  },[plan,jobId,files,renderedPlan,fps]);
  const validMaster = !!renderedPlan && clips.length===renderedPlan.shots.length &&
    plan.width===renderedPlan.width && plan.height===renderedPlan.height &&
    plan.shots.every((s,i) => samePixels(s,renderedPlan.shots[i]) && s.narration===renderedPlan.shots[i].narration);
  const final = jobId && files.includes("film.mp4") && validMaster ? urlFor(jobId,"film.mp4") : null;
  const duration = clips.reduce((sum,clip)=>sum+clip.frames,0);
  const hasMix = !!final && !!renderedPlan?.audio_tracks?.length;
  const hasCaptions = clips.some(c=>!!c.caption) && (!(finalMode && final) || !!renderedPlan?.subtitles);
  const inputProps = {clips,finalSrc:final,finalMode:finalMode&&!!final,sound:sound&&hasMix,captions:captions&&hasCaptions};
  if (!duration) return null;
  return <div className="timelinePlayback" aria-label="Odtwarzacz osi czasu">
    <div className="timelineScreen">
      <Player key={jobId || "plan"} ref={ref} component={TimelineComposition} inputProps={inputProps}
        durationInFrames={duration} compositionWidth={Math.max(16,Number(plan.width)||640)}
        compositionHeight={Math.max(16,Number(plan.height)||360)} fps={fps}
        controls showVolumeControls={hasMix} allowFullscreen
        style={{width:"100%",height:"100%",backgroundColor:"#0c100e",containerType:"inline-size"}} />
    </div>
    <div className="timelineOptions">
      <label>Widok <select aria-label="Wersja podglądu" value={finalMode&&final?"final":"shots"}
        onChange={e=>setFinalMode(e.target.value==="final")}>
        <option value="shots">Sekwencja ujęć</option>
        <option value="final" disabled={!final}>Gotowy film</option>
      </select></label>
      <label>Przejdź do <select aria-label="Przejdź do ujęcia" defaultValue=""
        onChange={e=>{if(e.target.value!=="")ref.current?.seekTo(clips[Number(e.target.value)].from);}}>
        <option value="" disabled>Wybierz ujęcie</option>
        {clips.map(c=><option key={c.index} value={c.index}>Ujęcie {c.index+1} · {(c.from/fps).toLocaleString("pl-PL")} s</option>)}
      </select></label>
      <label className="timelineCheck"><input type="checkbox" checked={sound&&hasMix} disabled={!hasMix}
        onChange={e=>setSound(e.target.checked)}/> Miks z eksportu</label>
      <label className="timelineCheck"><input type="checkbox" checked={captions&&hasCaptions} disabled={!hasCaptions}
        onChange={e=>setCaptions(e.target.checked)}/> Napisy</label>
    </div>
  </div>;
}
