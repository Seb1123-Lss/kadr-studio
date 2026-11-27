"use client";
import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import {useChat} from "@ai-sdk/react";
import {DefaultChatTransport} from "ai";
import TimelinePlayer from "./timeline-player";
import {ReactFlow,Background,Controls,Handle,Position,addEdge,applyNodeChanges} from "@xyflow/react";
import "@xyflow/react/dist/style.css";

const modes = {auto:"Automatycznie",ask:"Rozmowa z modelem",plan:"Scenopis",copilot:"Montaż i eksport",txt2img:"Obraz z tekstu",video:"Wideo z tekstu",voice:"Polski lektor",revise:"Poprawka ujęcia"};
const ops = {...modes,avatar:"Awatar",motion:"Ruch postaci",fusion:"Łączenie referencji",style:"Styl",inpaint:"Retusz",outpaint:"Rozszerzenie kadru"};
const statusNames = {done:"Gotowe",running:"W produkcji",queued:"W kolejce",error:"Błąd",interrupted:"Przerwano",canceled:"Anulowano"};
const core = "/api/core";
const editor = "http://127.0.0.1:7876/";
const fileLink = (id,file) => core+"/media/"+id+"/"+file.split("/").map(encodeURIComponent).join("/");
function kind(name) {
  if (/\.(mp4|webm|mov)$/i.test(name)) return "video";
  if (/\.(png|jpe?g|webp|bmp)$/i.test(name)) return "image";
  if (/\.(wav|mp3|ogg|m4a)$/i.test(name)) return "audio";
  return "file";
}
async function api(url,body) {
  const res = await fetch(url, body ? {method:"POST",headers:{"Content-Type":"application/json","X-Kadr-Request":"studio"},body:JSON.stringify(body)} : {cache:"no-store"});
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || "Błąd połączenia z lokalnym studiem.");
  return result;
}
function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem("kadr."+key)) ?? fallback; } catch {return fallback;}
}
function useSaved(key, initial) {
  const [state, set] = useState(initial);
  const [loaded,ready] = useState(false);
  useEffect(()=>{set(read(key,initial));ready(true);},[key]);
  useEffect(()=>{if(loaded){try{localStorage.setItem("kadr."+key,JSON.stringify(state));}catch{}}},[key,state,loaded]);
  return [state,set];
}
function Icon({name,size=18}) {
  const paths = {
    canvas:"M3 4h7v7H3z M14 3h7v7h-7z M5 15h7v6H5z M16 14h5v6h-5z",
    library:"M3 7h6l2 2h10v11H3z M5 4h6l2 2h6",
    queue:"M4 5h2m3 0h11 M4 12h2m3 0h11 M4 19h2m3 0h11",
    sliders:"M3 6h5m4 0h9M8 3v6m-5 6h11m4 0h3m-7-3v6",
    arrow:"M5 12h14m-6-6 6 6-6 6", send:"m4 4 17 8-17 8 4-8zm4 8h13",
    frame:"M3 9V4h5m8 0h5v5m0 6v5h-5M8 20H3v-5",
    link:"M10 6h9v9m0-9L8 17", play:"m7 4 13 8-13 8z",
    image:"M3 4h18v16H3z M3 16l6-5 4 3 4-6 4 5", film:"M3 5h18v14H3z M6 5v14m12-14v14",
    sound:"M4 10h4l5-4v12l-5-4H4z M16 9q4 3 0 6", agent:"M12 3v3m-6 1h12l2 3v7l-2 2H6l-2-2v-7z M8 12h1m6 0h1m-7 4h6",
    download:"M12 3v12m-4-4 4 4 4-4M4 17v4h16v-4", close:"m5 5 14 14M19 5 5 19",
    clock:"M12 4a8 8 0 1 0 .01 0 M12 7v5l4 2", plus:"M12 5v14M5 12h14",
    folder:"M4 6h6l2 3h8v11H4z", minus:"M5 12h14", hand:"M7 11V7m3 4V4m3 7V3m3 8V5m0 6v-1q3-2 3 1v4q-1 6-6 6h-2l-6-7q-1-3 2-2l2 2"
  };
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round"><path d={paths[name]}/></svg>;
}
function Media({entry,controls=false}) {
  const url=fileLink(entry.id,entry.file);
  if(entry.kind==="image") return <img loading="lazy" draggable="false" src={url} alt={entry.label}/>;
  if(entry.kind==="video") {
    const poster=entry.job?.result?.files?.find(f=>/storyboard\.jpg$|\.(png|jpg|webp)$/i.test(f));
    return <video controls={controls} poster={poster?fileLink(entry.id,poster):undefined} preload="metadata" src={url+"#t=0.001"} playsInline muted={!controls}/>;
  }
  if(entry.kind==="audio") return controls?<audio controls src={url}/>:<div className="wave"><Icon name="sound" size={42}/></div>;
  return <div className="wave"><Icon name="folder" size={42}/></div>;
}
const nodeTypes={material:MaterialNode};
function MaterialNode({data,selected}){
  const entry=data.entry;
  return <article className={"flowcard "+(selected?"picked":"")}>
    <Handle type="target" position={Position.Left}/>
    <button className="nodeposter nodrag" onDoubleClick={()=>data.open(entry)} onClick={()=>entry.kind==="image"?data.inspect(entry,"inpaint"):entry.kind==="video"?data.inspect(entry,"narrate"):data.open(entry)}><Media entry={entry}/></button>
    <div className="nodeTitle"><span>{entry.file}</span><button className="nodrag" title="Otwórz wynik" onClick={()=>data.open(entry)}><Icon name="link" size={14}/></button></div>
    <div className="quick nodrag">{entry.kind==="image"?[["video","Ożyw"],["inpaint","Zmień tło"],["avatar","Dodaj lektora"]].map(([a,l])=><button key={a} onClick={()=>data.inspect(entry,a)}>{l}</button>):<><button onClick={()=>data.open(entry)}>Podgląd pliku</button>{entry.kind==="video"&&<button onClick={()=>data.inspect(entry,"narrate")}>Dodaj lektora</button>}</>}</div>
    <Handle type="source" position={Position.Right}/>
  </article>;
}
function Canvas({entries,tiles,setTiles,onOpen,onInspect,onLibrary}) {
  const [links,setLinks]=useSaved("edges.v1",[]);
  const [view,setView]=useSaved("viewport.v2",{x:32,y:36,zoom:1});
  const [selected,setSelected]=useState(null);
  const [flow,setFlow]=useState(null);
  const nodes=tiles.flatMap(tile=>{
    const entry=entries.find(e=>e.key===tile.key);
    return entry?[{id:tile.key,type:"material",position:{x:tile.x,y:tile.y},width:242,height:198,selected:tile.key===selected,
      data:{entry,open:onOpen,inspect:onInspect}}]:[];
  });
  function changes(list){
    const apply=list.filter(c=>["position","remove","select"].includes(c.type));
    if(!apply.length)return;
    apply.forEach(c=>{if(c.type==="select"&&c.selected)setSelected(c.id);});
    if(apply.some(c=>c.type!=="select")){
      const changed=applyNodeChanges(apply,nodes);
      setTiles(changed.map(n=>({key:n.id,x:n.position.x,y:n.position.y})));
    }
  }
  const ids=new Set(nodes.map(n=>n.id));
  return <div className="canvas flowarea"><ReactFlow nodes={nodes} edges={links.filter(l=>ids.has(l.source)&&ids.has(l.target))}
    nodeTypes={nodeTypes} onNodesChange={changes} onConnect={conn=>setLinks(v=>addEdge({...conn,animated:false},v))}
    onEdgesChange={changes=>setLinks(v=>v.filter(edge=>!changes.some(c=>c.type==="remove"&&c.id===edge.id)))}
    onInit={setFlow} defaultViewport={view} onMoveEnd={(_,v)=>setView(v)} minZoom={.15} maxZoom={3}
    deleteKeyCode={["Backspace","Delete"]} colorMode="dark" proOptions={{hideAttribution:false}}>
    <Background color="#3b443b" gap={24} size={1.1}/><Controls showInteractive={false}/></ReactFlow>
    {!nodes.length&&<div className="emptyCanvas"><div className="mark"><i/><i/><i/></div><h2>Płótno projektu</h2><p>Dodaj materiał z biblioteki. Przeciągaj ujęcia i łącz je za boczne uchwyty.</p><button onClick={onLibrary}><Icon name="library"/>Otwórz bibliotekę</button></div>}
    {nodes.length>0&&<button className="fitgraph" onClick={()=>flow?.fitView({padding:.15})}><Icon name="frame" size={14}/>Dopasuj</button>}
  </div>;
}
export default function Studio() {
  const [tab,setTab]=useState("canvas"),[jobs,setJobs]=useState([]),[online,setOnline]=useState(false);
  const [tiles,setTiles]=useSaved("tiles.v1",[]),[plan,setPlan]=useSaved("plan.v1",null);
  const [planSource,setPlanSource]=useSaved("planSource.v1",null);
  const [mode,setMode]=useState("auto"),[prompt,setPrompt]=useState(""),[message,setMessage]=useState("");
  const [selected,select]=useState(null),[storage,setStorage]=useState({configured:false}),[confirm,setConfirm]=useState(false);
  const [reference,setReference]=useState(null),[uploading,setUploading]=useState(false),[archive,setArchive]=useState(false);
  async function attach(e) {
    const file=e.target.files?.[0];e.target.value="";if(!file)return;
    if(file.size>32*1024*1024){setMessage("Referencja może mieć do 32 MB.");return;}
    setUploading(true);
    try {
      const r=await fetch(core+"/api/upload/image",{method:"POST",headers:{"X-Kadr-Request":"studio","X-Filename":encodeURIComponent(file.name)},body:file});
      const data=await r.json();if(!r.ok)throw new Error(data.error);setReference(data);
    } catch(error) {setMessage(error.message);}
    finally {setUploading(false);}
  }
  const [inspector,setInspector]=useState(null);
  const startTime=useRef(Date.now()/1000), autoSeen=useRef(new Set()), initialBoard=useRef(false);
  const [chatReady,setChatReady]=useState(false);
  const transport=useMemo(()=>new DefaultChatTransport({api:"/api/chat",headers:{"X-Kadr-Request":"studio"}}),[]);
  const chat=useChat({transport,onData:part=>{if(part.type==="data-kadr"&&part.data.plan)setPlan(part.data.plan);},onError:e=>setMessage(e.message)});
  const busy=["streaming","submitted"].includes(chat.status);
  const messages=useMemo(()=>chat.messages.map(m=>{
    const info=m.parts?.find(p=>p.type==="data-kadr")?.data||{};
    return {role:m.role,text:m.parts?.filter(p=>p.type==="text").map(p=>p.text).join("")||"",...info};
  }),[chat.messages]);
  useEffect(()=>{const old=read("sdkchat.v1",[]);if(old?.length)chat.setMessages(old);setChatReady(true);},[]);
  useEffect(()=>{if(chatReady&&!busy){try{localStorage.setItem("kadr.sdkchat.v1",JSON.stringify(chat.messages.slice(-50)));}catch{}}},[chat.messages,chatReady,busy]);
  const bottom=useRef(null),chatForm=useRef(null);
  const refreshing=useRef(false);
  async function refresh() {
    if(refreshing.current)return;
    refreshing.current=true;
    try {const data=await api(core+"/api/jobs"); setJobs(data);setOnline(true);} catch {setOnline(false);}
    finally {refreshing.current=false;}
  }
  useEffect(()=>{refresh();api("/api/storage").then(setStorage).catch(()=>{});const timer=setInterval(refresh,3000);return()=>clearInterval(timer);},[]);
  useEffect(()=>{bottom.current?.scrollIntoView({block:"nearest"});},[messages,busy]);
  useEffect(()=>{if(!selected)return; function escape(e){if(e.key==="Escape")select(null);}window.addEventListener("keydown",escape);return()=>window.removeEventListener("keydown",escape);},[selected]);
  const entries=jobs.flatMap(j=>(j.result?.files||[]).filter(file=>kind(file)!=="file").map(file=>({key:j.id+"/"+file,id:j.id,file,kind:kind(file),label:file,job:j})));
  useEffect(()=>{
    if(!entries.length)return;
    const jobIds=new Set(messages.map(m=>m.job).filter(Boolean));
    const initial=!initialBoard.current&&!localStorage.getItem("kadr.boardInitialized");
    initialBoard.current=true;
    if(initial)localStorage.setItem("kadr.boardInitialized","true");
    let candidates=entries.filter(e=>(e.job.created>=startTime.current||jobIds.has(e.id))&&!autoSeen.current.has(e.id));
    if(initial&&!candidates.length&&!tiles.length) candidates=entries.filter(e=>e.kind!=="audio").slice(0,2);
    const unique=[];
    for(const e of candidates){if(!autoSeen.current.has(e.id)){autoSeen.current.add(e.id);unique.push(e);}}
    if(unique.length)setTiles(v=>{
      const next=[...v];
      for(const e of unique)if(!next.some(t=>t.key===e.key))next.push({key:e.key,x:(next.length%3)*266,y:Math.floor(next.length/3)*211});
      return next;
    });
  },[jobs,messages]);
  const active=jobs.filter(j=>["queued","running"].includes(j.status)).length;
  const timelineSource=jobs.find(j=>j.id===planSource?.id) || planSource;
  const loadedChatPlan=useRef(null);
  useEffect(()=>{
    const latest=[...messages].reverse().map(m=>jobs.find(j=>j.id===m.job)).find(j=>j&&["plan","copilot"].includes(j.op));
    if(!latest||latest.status!=="done"||loadedChatPlan.current===latest.id)return;
    loadedChatPlan.current=latest.id;
    if(planSource?.id!==latest.id)loadPlan(latest).catch(e=>setMessage(e.message));
  },[jobs,messages,planSource?.id]);
  async function loadPlan(job) {
    const output=job.result?.files?.find(f=>/scenopis|storyboard|plan\.json/i.test(f)&&f.endsWith(".json"));
    if(!output)throw new Error("To zadanie nie ma gotowego scenopisu.");
    const data=await api(fileLink(job.id,output));
    const next=data.shots?data:data.plan;
    if(!next?.shots)throw new Error("Nie rozpoznano listy ujęć.");
    setPlan(next);setPlanSource({id:job.id,result:{files:job.result.files,plan:next}});
    setMessage("Scenopis wczytany do rozmowy i osi czasu.");
  }
  async function send(e) {
    e?.preventDefault(); const content=prompt.trim(); if(!content||busy)return;
    setPrompt("");setMessage("");
    try {
      await chat.sendMessage({text:content},{body:{requestId:crypto.randomUUID(),mode,plan:plan||undefined,reference:reference?.id,archive}});
      setArchive(false);await refresh();
    } catch(err){setMessage(err.message);setPrompt(content);}
  }
  function pin(entry) {
    setTiles(v=>v.some(t=>t.key===entry.key)?v:[...v,{key:entry.key,x:(v.length%3)*266,y:Math.floor(v.length/3)*202}]);setTab("canvas");
  }
  async function backup() {
    try {const r=await api("/api/storage",{id:selected.id,file:selected.file,confirm:true});setMessage("Zapisano kopię w prywatnym buckecie "+r.bucket+".");}
    catch(e){setMessage(e.message);}setConfirm(false);
  }
  const handle=fn=>async()=>{try{await fn();}catch(e){setMessage(e.message);}};
  const open=e=>{select(e);setConfirm(false);setMessage("");};
  return <div className={"app"+(inspector?" inspecting":"")}>
    <header className="top"><div className="brand"><div className="logo">K</div>Kadr<span>Studio</span></div><div className="project">Pracownia multimedialna</div><div className={"status "+(online?"on":"")}><i/>{online?"Silnik lokalny":"Łączenie z silnikiem"}</div><a className="corelink" href={editor} target="_blank" rel="noreferrer">Edytor i eksport <Icon name="link" size={15}/></a></header>
    <nav className="rail">{[["canvas","Płótno"],["library","Biblioteka"],["queue","Kolejka"]].map(([key,label])=><button title={label} key={key} className={tab===key?"current":""} onClick={()=>setTab(key)}><Icon name={key} size={20}/><small>{label}</small></button>)}<a title="Narzędzia produkcji" href={editor} target="_blank" rel="noreferrer"><Icon name="sliders" size={20}/><small>Narzędzia</small></a></nav>
    <main><header className="sectionTitle"><div><h1>{tab==="canvas"?"Płótno":tab==="library"?"Biblioteka":"Kolejka produkcji"}</h1></div><span className="counter">{tab==="canvas"?tiles.length+" na płótnie":tab==="library"?entries.length+" plików":active+" w toku"}</span></header>
      {tab==="canvas"?<Canvas entries={entries} tiles={tiles} setTiles={setTiles} onOpen={open} onInspect={(entry,action)=>setInspector({entry,action})} onLibrary={()=>setTab("library")}/>:tab==="library"?<div className="panelScroll"><div className="gallery">{entries.map(e=><article className="asset" key={e.key}><button className="poster" onClick={()=>open(e)}><Media entry={e}/></button><div><small>{ops[e.job.op]} · {e.kind==="image"?"Obraz":e.kind==="video"?"Wideo":"Audio"}</small><b>{e.file}</b><button onClick={()=>pin(e)}><Icon name="plus" size={14}/>Na płótno</button></div></article>)}</div>{entries.length===0&&<p>Gotowe obrazy, klipy i nagrania pojawią się tutaj po renderze.</p>}</div>:<div className="panelScroll">{jobs.map(j=><article className="job" key={j.id}><div className="jobicon"><Icon name={j.op==="voice"?"sound":j.op==="txt2img"?"image":"film"}/></div><div><b>{ops[j.op]||j.op}</b><p>{j.error||j.params?.prompt||j.note}</p>{j.status==="running"&&<progress value={j.percent} max="100"/>}</div><div className="jobend"><small>{statusNames[j.status]}</small>{j.archive&&<small>Kopia: {j.archive.status}</small>}{["plan","copilot"].includes(j.op)&&j.status==="done"&&<button onClick={handle(()=>loadPlan(j))}>Wczytaj plan</button>}{j.status==="queued"&&<button onClick={handle(async()=>{await api(core+"/api/jobs/"+j.id+"/cancel",{});await refresh();})}>Anuluj</button>}</div></article>)}{!jobs.length&&<p>Kolejka jest pusta.</p>}</div>}
      <section className="timeline"><div><b><Icon name="film" size={16}/>Oś czasu</b>{plan?.shots?.length?<small>{plan.shots.length} ujęć · {plan.shots.reduce((s,t)=>s+Number(t.seconds),0)} s</small>:<small>Wczytaj gotowy scenopis z kolejki.</small>}</div>{plan?.shots?.length>0&&<><TimelinePlayer plan={plan} jobId={timelineSource?.id} files={timelineSource?.result?.files} renderedPlan={timelineSource?.result?.plan}/><div className="track">{plan.shots.map((s,i)=><button key={i} onClick={()=>{setMode("revise");setPrompt("Zmień tło w "+(i+1)+". scenie na ");chatForm.current?.focus();}} title={s.prompt}><b>{String(i+1).padStart(2,"0")}</b><span>{s.narration||s.prompt}</span><small>{s.seconds} s</small></button>)}</div></>}</section>
    </main>
    {inspector&&<aside className="inspectPanel"><header className="agentHeader"><div className="agentGlyph"><Icon name="sliders"/></div><div><b>Inspektor materiału</b><small>{inspector.entry.file}</small></div><button title="Zamknij inspektor" onClick={()=>setInspector(null)}><Icon name="close" size={15}/></button></header><iframe title="Ustawienia materiału i pędzel" className="inspector" src={editor+"?"+new URLSearchParams({embed:"1",job:inspector.entry.id,file:inspector.entry.file,action:inspector.action}).toString()}/></aside>}<aside className="chatPanel"><header className="agentHeader"><div className="agentGlyph"><Icon name="agent" size={21}/></div><div><b>Asystent produkcji</b><small><i/>Lokalny · 0 zł za API</small></div></header>
      <div className="conversation">{!messages.length&&<div className="intro"><h2>Od czego zaczynamy?</h2><p>Opisz film, zapytaj o ujęcie lub zleć wygenerowanie materiału.</p>{[["plan","Zaplanuj ujęcia","Stwórz scenopis do "],["txt2img","Wygeneruj obraz",""],["voice","Przygotuj lektora",""]].map(([m,label,text])=><button onClick={()=>{setMode(m);setPrompt(text);chatForm.current?.focus();}} key={m}>{label}<Icon name="arrow" size={15}/></button>)}</div>}{messages.map((m,i)=>{const job=m.job&&jobs.find(j=>j.id===m.job);return <div key={i} className={"bubble "+m.role+(m.error?" bad":"")}><small>{m.role==="user"?"Ty":"Asystent"}</small><p>{m.text}</p>{m.engine&&<small>{m.engine}</small>}{job&&<div className="chatJob"><b>{ops[job.op]} · {statusNames[job.status]}</b>{job.error&&<p>{job.error}</p>}{job.status==="done"&&["plan","copilot"].includes(job.op)&&<button onClick={handle(()=>loadPlan(job))}>Wczytaj scenopis</button>}{entries.filter(e=>e.id===job.id).slice(0,2).map(e=><button key={e.key} onClick={()=>pin(e)}>{e.file} ↗</button>)}</div>}</div>;})}{busy&&<p className="thinking">Asystent pracuje…</p>}<div ref={bottom}/></div>
      <form className="composer" onSubmit={send}><label>Tryb <select value={mode} onChange={e=>setMode(e.target.value)}>{Object.entries(modes).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select></label><textarea ref={chatForm} value={prompt} onChange={e=>setPrompt(e.target.value)} maxLength={3500} placeholder="Opisz swoje ujęcie…" aria-label="Wiadomość do asystenta" onKeyDown={e=>{if(e.key==="Enter"&&(e.ctrlKey||e.metaKey))send(e);}}/><div className="attachments"><label className="attachLink">+ Referencja<input aria-label="Dodaj obraz referencyjny" disabled={uploading} type="file" accept="image/png,image/jpeg,image/webp" onChange={attach}/></label>{reference&&<button type="button" title="Odłącz referencję" onClick={()=>setReference(null)}>{reference.name} ×</button>}</div>
      {storage.configured&&<label className="backupChoice"><input type="checkbox" checked={archive} onChange={e=>setArchive(e.target.checked)}/>Archiwizuj wynik tego zlecenia w prywatnym Supabase zgodnie z taryfą konta</label>}
      <div><small>Ctrl + Enter</small><button className="send" disabled={busy||uploading||!prompt.trim()} title="Wyślij wiadomość"><Icon name="send" size={15}/>Wyślij</button></div></form>
    </aside>
    {message&&<div className="toast" role="status">{message}<button title="Zamknij komunikat" onClick={()=>setMessage("")}><Icon name="close" size={13}/></button></div>}
    {selected&&<div className="overlay" onClick={()=>select(null)}><section className="modal" role="dialog" aria-modal="true" aria-label={selected.file} onClick={e=>e.stopPropagation()}><header><div><small>{ops[selected.job.op]}</small><h2>{selected.file}</h2></div><button title="Zamknij podgląd" onClick={()=>select(null)}><Icon name="close"/></button></header><div className="large"><Media entry={selected} controls/></div><p>{selected.job.result.engine}</p><footer><a className="action" href={fileLink(selected.id,selected.file)} download={selected.file}><Icon name="download" size={15}/>Pobierz</a><button onClick={()=>{pin(selected);select(null);}}>Dodaj do płótna</button>{storage.configured&&<button onClick={()=>setConfirm(true)}>Kopia Supabase</button>}{selected.job.result.request_id&&<button onClick={handle(async()=>{const r=await api("/api/provider-status",{id:selected.id});setMessage("Status fal: "+r.status);})}>Status fal</button>}</footer>{confirm&&<div className="confirm">Wysłać wybrany plik do prywatnego bucketu {storage.bucket}? Transfer i miejsce podlegają taryfie Twojego konta.<button onClick={backup}>Wyślij jeden plik</button><button onClick={()=>setConfirm(false)}>Wróć</button></div>}</section></div>}
  </div>;
}

