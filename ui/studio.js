"use strict";
const $=id=>document.getElementById(id);
function el(tag,text,cls){const n=document.createElement(tag); if(text!=null)n.textContent=text;if(cls)n.className=cls;return n}
function btn(text,fn,cls="minor"){const b=el("button",text,cls);b.type="button";b.onclick=()=>Promise.resolve(fn()).catch(notice);return b}
function notice(e){$("notice").textContent=e.message||String(e)}
async function api(path,body){const options=body===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json","X-Kadr-Request":"studio"},body:JSON.stringify(body)};
 const response=await fetch(path,options);const data=await response.json();if(!response.ok)throw Error(data.error||response.statusText);return data}
const modes={director:["◩","Reżyser","Stół reżyserski","Brief produkcji"],image:["▧","Obraz","Pracownia obrazu","Obraz i edycja"],video:["▷","Wideo","Pracownia wideo","Parametry ujęcia"],motion:["⌁","Ruch","Ruch postaci","Przeniesienie pozy"],avatar:["◉","Awatar","Mówiący portret","Portret i dialog"],voice:["≋","Dźwięk","Studio głosu","Polski lektor"]};
const ops={narrate:"Film z lektorem",plan:"Storyboard",copilot:"Montaż filmu",txt2img:"Obraz z opisu",fusion:"Połącz dwa obrazy",style:"Przenieś styl",inpaint:"Zmień fragment",outpaint:"Rozszerz kadr",video:"Ujęcie wideo",motion:"Transfer ruchu",voice:"Lektor",avatar:"Mówiący awatar"};
const roles={image:"Obraz bazowy",reference:"Druga referencja",mask:"Maska obszaru",last:"Ostatnia klatka",audio:"Własne nagranie",video:"Nagranie ruchu",music:"Podkład muzyczny",plan:"Scenopis JSON"};
const cams={zoom_in:"Najazd",zoom_out:"Odjazd",pan_left:"Panorama w lewo",pan_right:"Panorama w prawo",static:"Statycznie"};
const engines={camera:"Ruch kamery · CPU",rife:"Klatki kluczowe RIFE · CPU",ltx:"LTX-Video · kolejka GPU",wan:"Wan · kolejka GPU"};
const labels={queued:"Oczekuje",running:"Trwa",done:"Gotowe",error:"Błąd",canceled:"Anulowano",interrupted:"Przerwane"};
let mode="director",operation="plan",selected=null,jobs=[],shotPlan=null,sourceJob=null,prefs={},material={},localFiles={},cap={},paintLayer,paintImage;
let pendingId=null,pendingHash="",playbackKey="";
const saved=JSON.parse(localStorage.getItem("kadr.draft")||"{}");
const query=new URLSearchParams(location.search);
const embedded=query.get("embed")==="1";
function persist(){if(!embedded)localStorage.setItem("kadr.draft",JSON.stringify({prompt:$("prompt").value,plan:shotPlan,source:sourceJob,inputs:material,prefs}))}
function selectField(name,title,options,defaultValue,group="fields"){
 const lab=el("label",title);const sel=el("select");sel.id="f-"+name;
 Object.entries(options).forEach(([k,v])=>{const o=el("option",v);o.value=k;sel.append(o)});
 sel.value=prefs[name]??defaultValue;if(!sel.value)sel.selectedIndex=0;
 sel.onchange=()=>{prefs[name]=sel.value;persist();if(name==="provider")costInfo()};lab.append(sel);$(group).append(lab)}
function field(name,title,defaultValue,min,max,step=1,group="advanced"){
 const lab=el("label",title),i=el("input");
 const percent=["strength","mix","music_volume"].includes(name);
 i.type=percent?"range":"number";i.id="f-"+name;i.min=min;i.max=max;i.step=step;
 const value=Number(prefs[name]??defaultValue);
 i.value=(Number.isFinite(value)&&value>=min&&value<=max)?value:defaultValue;
 if(percent){const out=el("output");out.setAttribute("for",i.id);const update=()=>{out.value=Math.round(Number(i.value)*100)+"%"};i.oninput=update;update();lab.append(out)}
 i.onchange=()=>{prefs[name]=i.value;persist()};lab.append(i);$(group).append(lab)}
function check(name,title,def){const l=el("label",null,"check"),i=el("input");i.type="checkbox";i.id="f-"+name;i.checked=prefs[name]??def;i.onchange=()=>{prefs[name]=i.checked;persist()};l.append(i,document.createTextNode(title));$("advanced").append(l)}
function allowedRoles(){return ({plan:["image","last","music","audio","plan","mask"],copilot:["image","last","music","audio","plan","mask"],txt2img:[],fusion:["image","reference"],style:["image","reference"],inpaint:["image","mask"],outpaint:["image"],video:["image","last","audio"],motion:["image","video"],avatar:["image","audio"],voice:[],narrate:["video","audio"]})[operation]}
function kind(r){return ({reference:"image",mask:"image",last:"image",music:"audio"})[r]||r}
async function upload(role,file){const t=kind(role);const res=await fetch("/api/upload/"+t,{method:"POST",headers:{"X-Kadr-Request":"studio","X-Filename":encodeURIComponent(file.name)},body:file});const v=await res.json();if(!res.ok)throw Error(v.error);material[role]={id:v.id,name:file.name};localFiles[role]=file;persist();drawUploads()}
function drawUploads(){const box=$("uploads");box.replaceChildren();allowedRoles().forEach(r=>{const row=el("div",null,"uploadline"),label=el("label",roles[r]),input=el("input");
 input.type="file";input.accept=({image:"image/png,image/jpeg,image/webp,image/bmp",video:"video/*",audio:"audio/*",plan:".json"})[kind(r)];input.onchange=async()=>{if(input.files[0]){try{await upload(r,input.files[0])}catch(e){notice(e)}}};label.append(input);
 if(material[r]){label.append(el("small"," ✓ "+material[r].name));row.append(label,btn("×",()=>{delete material[r];delete localFiles[r];persist();drawUploads()}))}else row.append(label);
 if(r==="mask"&&localFiles.image)row.append(btn("Maluj",openMask));box.append(row)})}
function currentProvider(){return $("f-provider")?.value||"local"}
function costInfo(){const key=currentProvider();$("billing").textContent=key==="local"?"Lokalnie · 0 zł opłat API":(cap[key]?.key_present?"Klucz skonfigurowany":"Brak klucza API")+" · wycena przed wysłaniem";$("go").textContent=key!=="local"?"Sprawdź wycenę":operation==="plan"?"Zbuduj storyboard":operation==="voice"?"Nagraj lektora":"Generuj"}
function form(){if(!embedded)Object.keys(modes).forEach(k=>document.querySelector('[data-mode="'+k+'"]').classList.toggle("active",k===mode));
 $("title").textContent=modes[mode][2];$("formtitle").textContent=modes[mode][3];$("promptlabel").textContent=mode==="voice"||mode==="avatar"?"Tekst po polsku":mode==="director"?"Co chcesz stworzyć?":"Opis";
 $("fields").replaceChildren();$("advanced").replaceChildren();$("opselect").replaceChildren();
 if(mode==="image"){const l=el("label","Operacja"),s=el("select");Object.keys(ops).filter(k=>["txt2img","style","fusion","inpaint","outpaint"].includes(k)).forEach(k=>{const o=el("option",ops[k]);o.value=k;s.append(o)});s.value=operation;s.onchange=()=>{operation=s.value;form()};l.append(s);$("opselect").append(l)}
 if(mode==="director"){selectField("planner","Planowanie",{auto:"Model lokalny + kontrola",llm:"Lokalny model GGUF",rules:"Szybki plan regułowy"},"auto");selectField("format","Kadr",{auto:"Według briefu",vertical:"Pion 9:16",wide:"Poziom 16:9",square:"Kwadrat"},"auto");field("scenes","Liczba scen (0 = auto)",0,0,8);field("seconds","Sekundy na scenę (0 = auto)",0,0,12);check("voice","Polski lektor",true);check("subtitles","Napisy i plik SRT",true);check("soundtrack","Podkład według scenopisu",true);check("previews","Wygeneruj podgląd ujęć",true);field("music_volume","Głośność podkładu",.17,0,1,.01)}
 if(mode==="video"){selectField("video_engine","Silnik",engines,"camera");selectField("camera","Kamera",cams,"zoom_in");field("seconds","Długość (s)",3,1,30,1,"fields");selectField("format","Format",{wide:"Poziom 16:9",vertical:"Pion 9:16",square:"Kwadrat"},"wide")}
 if(["txt2img","style","fusion"].includes(operation))selectField("format","Proporcje wyniku",{auto:"Natywne",wide:"Poziom 16:9",vertical:"Pion 9:16",square:"Kwadrat"},"auto");
 if(["inpaint","outpaint"].includes(operation))selectField("edit_crop","Kadr po edycji",{auto:"Zachowaj cały obraz",wide:"Przytnij do 16:9",vertical:"Przytnij do 9:16",square:"Przytnij do kwadratu"},"auto");
 if(mode==="voice"){const l=el("label","Operacja"),s=el("select");for(const [k,v] of [["voice","Wygeneruj nagranie"],["narrate","Dodaj lektora do filmu"]]){const o=el("option",v);o.value=k;s.append(o)}s.value=operation;s.onchange=()=>{operation=s.value;form()};l.append(s);$("opselect").append(l)}
 if(mode==="avatar")field("seconds","Limit wyceny dla Sync (s)",15,1,30,1,"advanced");
 if(mode==="image"||mode==="director"||mode==="video"){selectField("backend","Generator obrazu",{cpu:"SDXS · CPU",comfy:"SD 1.5 · kolejka GPU"},"cpu","advanced");field("seed","Ziarno",42,0,4294967295)}
 if(["fusion","inpaint","style","outpaint"].includes(operation))field("strength","Siła zmiany",({style:.32,fusion:.34,inpaint:.83,outpaint:.8})[operation],0,1,.01,"fields");
 if(operation==="outpaint")field("expand_percent","Margines na stronę (%)",25,5,100,1,"fields");
 if(operation==="fusion")field("mix","Udział drugiego obrazu",.5,0,1,.01,"fields");
 const ps={local:"Lokalny"};Object.entries(cap).forEach(([k,p])=>{if(p.op===operation)ps[k]=p.name});if(Object.keys(ps).length>1)selectField("provider","Dostawca",ps,"local","advanced");
 drawUploads();costInfo()}
function switchMode(m){mode=m;operation=m==="director"?"plan":m==="image"?"txt2img":m;form()}
function readParams(){const p={prompt:$("prompt").value.trim()};document.querySelectorAll("[id^=f-]").forEach(n=>{const k=n.id.slice(2);if(k==="format"||k==="edit_crop"){let sizes={wide:[640,360],vertical:[360,640],square:[512,512]}[n.value];if(sizes)[p.width,p.height]=sizes;return}
 const v=n.type==="checkbox"?n.checked:["range","number"].includes(n.type)?Number(n.value):n.value;if((k==="seconds"||k==="scenes")&&v===0)return;p[k]=v});if(["voice","avatar"].includes(operation))p.text=p.prompt;return p}
function getInputs(){const i={};allowedRoles().forEach(r=>{if(material[r])i[r]=material[r].id});return i}
function offer(q){return new Promise(resolve=>{$("offertext").replaceChildren(el("p",q.name+" · szacunkowo "+q.usd+" USD"),el("p","Wysyłane dane: "+q.scope+"."));const link=el("a","Cennik dostawcy");link.href=q.pricing;link.target="_blank";link.rel="noreferrer";$("offertext").append(link);$("offer").showModal();$("offer").onclose=()=>resolve(false);$("nocost").onclick=()=>$("offer").close();$("yescost").onclick=()=>{resolve(true);$("offer").close()}})}
async function submit(op=operation,p=readParams(),inputs=getInputs()){
 $("notice").textContent="";$("go").disabled=true;$("export").disabled=true;
 try{if(p.provider&&p.provider!=="local"){const q=await api("/api/quote",{op,params:p,inputs});if(!q.key_present)throw Error("Brak klucza "+cap[p.provider].variable+". Szacunek: "+q.usd+" USD. Ustawienia są w sekcji Silniki i koszty.");if(!await offer(q))return;p.quote=q.quote;p.consent=true}
 const body={op,params:p,inputs};const h=JSON.stringify(body);if(h!==pendingHash||!pendingId){pendingId=crypto.randomUUID();pendingHash=h}body.request_id=pendingId;
 const j=await api("/api/jobs",body);selected=j.id;pendingId=null;playbackKey="";$("notice").textContent="Dodano do kolejki.";await refresh()}finally{$("go").disabled=false;$("export").disabled=false}}
function media(j,f){return "/media/"+j.id+"/"+f.split("/").map(encodeURIComponent).join("/")}
function preview(url,name){const v=$("viewer");v.replaceChildren();const type=/\.mp4$/i.test(name)?"video":/\.(wav|mp3|ogg)$/i.test(name)?"audio":"img";const n=el(type);n.src=url;if(type==="img")n.alt=name;else{n.controls=true;n.preload="metadata"}v.append(n)}
function showJob(j){const key=j.id+":"+j.status+":"+j.percent+":"+j.note;if(playbackKey===key)return;playbackKey=key;$("viewer").replaceChildren();$("links").replaceChildren();$("caption").replaceChildren(el("span",ops[j.op]||j.op),el("span",j.result.engine||labels[j.status]));$("viewinfo").textContent=labels[j.status];
 if(j.status!=="done"){const b=el("div",j.error||j.note,"statebar");if(j.status==="running"){const pr=el("progress");pr.value=j.percent;pr.max=100;b.append(pr)}$("viewer").append(b);return}
 const files=j.result.files;const f=j.op==="plan"?"storyboard.jpg":files.find(f=>/\.(mp4|png|jpg|wav|mp3)$/i.test(f));if(f)preview(media(j,f),f);
 files.filter(f=>!/^ujecie-|^kadr-/.test(f)).forEach(f=>{const a=el("a",f);a.href=media(j,f);a.download=f;$("links").append(a)});
 if(j.result.plan&&sourceJob!==j.id){shotPlan=structuredClone(j.result.plan);sourceJob=j.id;prefs.seed=j.params.seed??j.result.plan?.seed??42;material={};localFiles={};for(const [r,id] of Object.entries(j.inputs)){material[r]={id,name:"Materiał projektu"}}drawUploads();drawTimeline();persist()}}
function drawTimeline(){const holder=$("shots");holder.replaceChildren();$("timeline").hidden=!shotPlan;if(!shotPlan)return;let t=0;
 shotPlan.shots.forEach((s,i)=>{const card=el("article",null,"shot"),head=el("div",null,"shothead");head.append(el("strong","Ujęcie "+(i+1)),el("small",t+" s"));t+=Number(s.seconds);
 const move=d=>{const n=i+d;if(n<0||n>=shotPlan.shots.length)return;[shotPlan.shots[i],shotPlan.shots[n]]=[shotPlan.shots[n],shotPlan.shots[i]];persist();drawTimeline()};head.append(btn("‹",()=>move(-1)),btn("›",()=>move(1)));card.append(head);
 if(s.preview_file&&sourceJob){const img=el("img");img.className="thumb";img.alt="Podgląd ujęcia "+(i+1);img.src=media({id:sourceJob},"kadr-"+String((Number(s.preview_file.match(/\d+/)?.[0]))||i+1).padStart(2,"0")+".png");const b=btn("",()=>preview(media({id:sourceJob},s.preview_file),s.preview_file));b.append(img);card.append(b)}
 for(const [k,title] of [["prompt","Obraz"],["narration","Lektor"],["revision","Zmiana obrazu"]]){const l=el("label",title),a=el("textarea");a.rows=k==="prompt"?2:1;a.value=s[k]||"";a.oninput=()=>{s[k]=a.value;persist()};l.append(a);card.append(l)}
 const grid=el("div",null,"fields");for(const [k,title,choices] of [["camera","Kamera",cams],["video_engine","Silnik",engines],["source","Źródło",{generate:"Kadr generowany",image:"Wspólna referencja",last:"Ostatnia klatka"}],["framing","Wypełnienie",{contain:"Cały produkt",cover:"Pełny kadr"}]]){const l=el("label",title),inp=el("select");Object.entries(choices).forEach(([v,label])=>{const o=el("option",label);o.value=v;inp.append(o)});inp.value=s[k]||({video_engine:"camera",camera:"static",source:"generate",framing:"contain"})[k];inp.onchange=()=>{s[k]=inp.value;persist()};l.append(inp);grid.append(l)}
 const dur=el("label","Sekundy"),n=el("input");n.type="number";n.min=1;n.max=30;n.value=s.seconds;n.onchange=()=>{s.seconds=Math.max(1,Math.min(30,Number(n.value)||1));persist();drawTimeline()};dur.append(n);grid.append(dur);card.append(grid);holder.append(card)});$("duration").textContent=t+" s · "+shotPlan.width+" × "+shotPlan.height+" · 24 kl./s"}
function drawQueue(){const box=$("jobs");box.replaceChildren();$("count").textContent=String(jobs.length)+" zadań";if(!jobs.length)box.append(el("p","Twoje zadania i gotowe pliki pojawią się tutaj.","empty"));
 jobs.forEach(j=>{const row=el("div",null,"job"),title=(j.params.plan?.title||j.params.prompt||j.params.text||ops[j.op]);const name=btn(ops[j.op]+" · "+title,()=>{selected=j.id;playbackKey="";showJob(j)},"jobname");name.title=title;const st=el("small",labels[j.status]+" · "+(j.status==="running"?j.percent+"%":new Date(j.created*1000).toLocaleTimeString("pl",{hour:"2-digit",minute:"2-digit"})),j.status==="error"?"error":"");row.append(name,st);if(j.status==="queued")row.append(btn("Anuluj",async()=>{await api("/api/jobs/"+j.id+"/cancel",{});await refresh()}));else if(j.can_resume)row.append(btn("Odbierz wynik",async()=>{await api("/api/jobs/"+j.id+"/resume",{});await refresh()}));else if(["error","interrupted","canceled"].includes(j.status)&&(!j.params.provider||j.params.provider==="local"))row.append(btn("Ponów",async()=>{selected=(await api("/api/jobs/"+j.id+"/retry",{request_id:crypto.randomUUID()})).id;await refresh()}));box.append(row)})}
let refreshing=false;async function refresh(){if(refreshing)return;refreshing=true;try{jobs=await api("/api/jobs");drawQueue();const j=jobs.find(j=>j.id===selected);if(j)showJob(j);$("connection").textContent="Studio online"}finally{refreshing=false}}
function openMask(){paintImage=new Image();const url=URL.createObjectURL(localFiles.image);paintImage.onload=()=>{URL.revokeObjectURL(url);const c=$("paint");c.width=paintImage.naturalWidth;c.height=paintImage.naturalHeight;paintLayer=el("canvas");paintLayer.width=c.width;paintLayer.height=c.height;redraw();$("maskdialog").showModal()};paintImage.src=url}
function redraw(){const c=$("paint"),ctx=c.getContext("2d");ctx.drawImage(paintImage,0,0);ctx.globalAlpha=.65;ctx.drawImage(paintLayer,0,0);ctx.globalAlpha=1}
function paint(e){const c=$("paint"),r=c.getBoundingClientRect(),scale=Math.min(r.width/c.width,r.height/c.height);const x=(e.clientX-r.left-(r.width-c.width*scale)/2)/scale,y=(e.clientY-r.top-(r.height-c.height*scale)/2)/scale;const ctx=paintLayer.getContext("2d");ctx.fillStyle="white";ctx.beginPath();ctx.arc(x,y,Number($("brush").value)/200*Math.min(c.width,c.height),0,2*Math.PI);ctx.fill();redraw()}
$("paint").onpointerdown=e=>{$("paint").setPointerCapture(e.pointerId);paint(e)};$("paint").onpointermove=e=>{if(e.buttons===1)paint(e)};$("clearpaint").onclick=()=>{paintLayer.getContext("2d").clearRect(0,0,paintLayer.width,paintLayer.height);redraw()};$("maskclose").onclick=()=>$("maskdialog").close();
$("savemask").onclick=()=>{const c=el("canvas");c.width=paintLayer.width;c.height=paintLayer.height;const ctx=c.getContext("2d");ctx.fillStyle="black";ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(paintLayer,0,0);c.toBlob(async blob=>{try{await upload("mask",new File([blob],"maska.png",{type:"image/png"}));$("maskdialog").close()}catch(e){notice(e)}},"image/png")};
$("applychange").onclick=async()=>{try{const v=await api("/api/revise",{plan:shotPlan,instruction:$("change").value});shotPlan=v.plan;drawTimeline();persist();notice("Zmieniono ujęcie "+v.shot_index+". Eksport uwzględni poprawkę.")}catch(e){notice(e)}};
$("export").onclick=()=>{const inputs={};for(const r of ["image","last","music","audio","mask"])if(material[r])inputs[r]=material[r].id;submit("copilot",{...readParams(),seed:Number(prefs.seed??42),provider:"local",plan:shotPlan},inputs).catch(notice)};
$("go").onclick=()=>submit().catch(notice);$("prompt").oninput=persist;
$("new").onclick=()=>{shotPlan=null;sourceJob=null;selected=null;material={};localFiles={};prefs={};$("prompt").value="";$("viewer").replaceChildren(cover());$("caption").replaceChildren();$("links").replaceChildren();$("notice").textContent="";drawTimeline();switchMode("director");persist()};
function cover(){const c=el("div",null,"cover");const t=el("div",null,"covertext");t.append(el("small","Kadr z próby studia"),document.createTextNode("Pierwsze ujęcie"));c.append(t);return c}
async function init(){material=saved.inputs||{};prefs=saved.prefs||{};shotPlan=saved.plan||null;sourceJob=saved.source||null;$("prompt").value=saved.prompt||"";Object.entries(modes).forEach(([k,v])=>{const b=btn("",()=>switchMode(k),"navbtn");b.dataset.mode=k;b.append(el("i",v[0]),document.createTextNode(v[1]));$("modes").append(b)});$("viewer").append(cover());let st=await api("/api/status");cap=st.providers;$("disk").textContent=st.free_gb+" GB wolne";switchMode("director");drawTimeline();$("info").onclick=async()=>{st=await api("/api/status");const box=$("providers");box.replaceChildren(el("h3","Lokalna biblioteka"),el("p",st.data+" · 0 zł opłat API. Energia elektryczna według Twojej taryfy."));Object.entries(st.verification).forEach(([k,v])=>box.append(el("p",k+" — "+v)));for(const p of Object.values(st.providers)){const a=el("a","Cennik");a.href=p.link;a.target="_blank";a.rel="noreferrer";box.append(el("h3",p.name),el("p",(p.key_present?"Klucz obecny":"Brak klucza")+" · "+p.variable+" · brak płatnego testu"),a)}$("settings").showModal()};await refresh();setInterval(()=>refresh().catch(()=>{$("connection").textContent="Brak połączenia"}),2600)}
async function inspector(){
 if(!embedded)return;
 document.body.classList.add("embedded");material={};localFiles={};prefs={};sourceJob=null;shotPlan=null;
 const id=query.get("job"),name=query.get("file"),action=query.get("action")||"style";
 if(!id||!name)throw Error("Wybierz plik na płótnie.");
 const j=await api("/api/jobs/"+id);if(!j.result?.files?.includes(name))throw Error("Wybrany wynik jest niedostępny.");
 const video=/\.(mp4|webm|mov)$/i.test(name);
 operation=video&&["avatar","voice","narrate"].includes(action)?"narrate":action;
 mode=({narrate:"voice",video:"video",avatar:"avatar",inpaint:"image",style:"image",outpaint:"image",fusion:"image",voice:"voice"})[operation]||"image";
 if(!["narrate","video","avatar","inpaint","style","outpaint","fusion","voice"].includes(operation))operation="style";
 $("prompt").value="";form();
 const res=await fetch(media(j,name));if(!res.ok)throw Error("Nie udało się wczytać materiału.");
 const file=new File([await res.blob()],name,{type:res.headers.get("Content-Type")});
 await upload(video?"video":"image",file);
 $("formtitle").textContent=operation==="narrate"?"Dodaj lektora do filmu":ops[operation];
 if(operation==="inpaint")$("prompt").placeholder="Opisz nową zawartość fragmentu, a następnie kliknij Maluj.";
 else if(operation==="narrate"||operation==="avatar")$("prompt").placeholder="Wpisz tekst lektora lub dodaj własne nagranie.";
 else $("prompt").placeholder="Opisz zmianę lub ruch kamery.";
}
async function openInspector(){
 cap=(await api("/api/status")).providers;
 await inspector();
 document.documentElement.classList.remove("loading-material");
}
if(embedded)openInspector().catch(e=>{$("material-status").textContent=e.message||"Nie udało się wczytać materiału."});
else init().catch(notice);
