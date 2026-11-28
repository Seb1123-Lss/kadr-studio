"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {createClient, type Session, type SupabaseClient} from "@supabase/supabase-js";
import "./hosted.css";

type Offer={op:string,label:string,details:string,credits:number,cost_usd:number};
type Settings={configured:boolean,auth?:{url:string,anonKey:string},operations:Offer[]};
type Job={id:string,op:string,status:string,prompt:string,credits:number,error?:string,result_url?:string,result_until?:number};
const states:Record<string,string>={reserved:"Zarezerwowane kredyty",submitting:"Wysyłanie",queued:"Oczekuje",running:"Trwa generacja",done:"Gotowe",failed:"Błąd",uncertain:"Sprawdzenie rozliczenia"};
async function call(path:string,token?:string,body?:unknown){
  const r=await fetch("/api/hosted/"+path,{method:body?"POST":"GET",cache:"no-store",headers:{
    ...(token?{Authorization:"Bearer "+token}:{}),...(body?{"Content-Type":"application/json"}:{})},
    body:body?JSON.stringify(body):undefined});
  const v=await r.json();
  if(!r.ok)throw Error(v.error||"Serwer nie obsłużył żądania.");
  return v;
}
export default function HostedStudio(){
  const [st,setSt]=useState<Settings|null>(null),[session,setSession]=useState<Session|null>(null);
  const auth=useRef<SupabaseClient|null>(null),req=useRef<{prompt:string,id:string,op:string}|null>(null);
  const currentUser=useRef<string|null>(null),pollIndex=useRef(0);
  const [email,setEmail]=useState(""),[pass,setPass]=useState(""),[prompt,setPrompt]=useState("");
  const [emailLink,setEmailLink]=useState(false),[loginNotice,setLoginNotice]=useState("");
  const [jobs,setJobs]=useState<Job[]>([]),[balance,setBalance]=useState(0),[confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[loading,setLoading]=useState(true);
  const [operation,setOperation]=useState("txt2img");
  const offer=st?.operations?.find(o=>o.op===operation);
  useEffect(()=>{let alive=true,unsub:(()=>void)|undefined;call("status").then(async info=>{
    if(!alive)return;setSt(info);
    if(info.auth?.url&&info.auth.anonKey){
      if(new URLSearchParams(window.location.hash.slice(1)).get("error_code")==="otp_expired"){
        setEmailLink(true);
        setError("Link do logowania wygasł lub został już użyty. Poproś o nowy link.");
      }
      const client=createClient(info.auth.url,info.auth.anonKey);auth.current=client;
      const listener=client.auth.onAuthStateChange((_event,s)=>{if(alive){currentUser.current=s?.user.id??null;setSession(s)}});
      unsub=()=>listener.data.subscription.unsubscribe();
    }
  }).catch(e=>{if(alive)setError(e.message)}).finally(()=>{if(alive)setLoading(false)});
    return()=>{alive=false;unsub?.()};},[]);
  useEffect(()=>{
    const user=session?.user.id;
    setJobs([]);setBalance(0);setError("");setLoginNotice("");setConfirm(false);setPrompt("");req.current=null;
    if(!user)return;
    try {
      const saved=JSON.parse(sessionStorage.getItem("kadr-pending-"+user)||"null");
      if(saved&&typeof saved.prompt==="string"&&typeof saved.id==="string"){
        req.current={...saved,op:saved.op||"txt2img"};setPrompt(saved.prompt);setOperation(saved.op||"txt2img");
      }
    } catch { /* Session storage is optional in private browsing. */ }
  },[session?.user.id]);
  const refresh=useCallback(async()=>{
    if(!session)return;
    const user=session.user.id;
    const data=await call("jobs",session.access_token);
    const items:Job[]=data.jobs;
    const pending=items.filter(j=>["queued","running","submitting","reserved"].includes(j.status));
    let nextBalance=data.balance;
    if(pending.length){
      const item=pending[pollIndex.current++ % pending.length];
      const update=await call("jobs/"+item.id,session.access_token);
      Object.assign(item,update.job);
      if(item.result_url)item.result_until=Date.now()+270000;
      nextBalance=update.balance;
    }
    if(currentUser.current!==user)return;
    setJobs(old=>items.map(item=>{
      const last=old.find(j=>j.id===item.id);
      if(!item.result_url&&item.status==="done"&&last?.result_url&&(last.result_until||0)>Date.now())
        return {...item,result_url:last.result_url,result_until:last.result_until};
      return item;
    }));
    setBalance(nextBalance);
  },[session]);
  useEffect(()=>{if(!session)return;let stop=false,t:ReturnType<typeof setTimeout>;
    const tick=async()=>{try{if(!stop)await refresh()}catch(e){if(!stop)setError((e as Error).message)}
      if(!stop)t=setTimeout(tick,5000)};void tick();return()=>{stop=true;clearTimeout(t)};},[session,refresh]);
  async function login(e:React.FormEvent){
    e.preventDefault();
    if(!auth.current||busy)return;
    setBusy(true);setError("");setLoginNotice("");
    try{
      if(emailLink){
        const {error}=await auth.current.auth.signInWithOtp({
          email:email.trim(),
          options:{shouldCreateUser:false,emailRedirectTo:window.location.origin}
        });
        if(error?.status===429){
          setError("Odczekaj chwilę i spróbuj ponownie.");
        }else if(error&&error.code!=="otp_disabled"&&error.code!=="user_not_found"){
          setError("Nie udało się wysłać linku do logowania. Spróbuj ponownie lub użyj hasła.");
        }else{
          setLoginNotice("Jeśli masz konto pod tym adresem, sprawdź pocztę i otwórz link do pracowni.");
        }
      }else{
        const {error}=await auth.current.auth.signInWithPassword({email:email.trim(),password:pass});
        if(error)setError("Logowanie nie powiodło się. Sprawdź dane konta.");
        else setPass("");
      }
    }catch{
      setError("Nie udało się połączyć z usługą logowania. Spróbuj ponownie.");
    }finally{setBusy(false)}
  }
  async function submit(){if(!offer||!session||!confirm||busy)return;setBusy(true);setError("");
    if(!req.current||req.current.prompt!==prompt||req.current.op!==offer.op)req.current={id:crypto.randomUUID(),prompt,op:offer.op};
    const user=session.user.id;
    try{sessionStorage.setItem("kadr-pending-"+user,JSON.stringify(req.current))}catch{}
    try{const v=await call("jobs",session.access_token,{op:offer.op,prompt,request_id:req.current.id,confirm:true,expected_credits:offer.credits});
      try{sessionStorage.removeItem("kadr-pending-"+user)}catch{}
      if(currentUser.current!==user)return;
      req.current=null;setConfirm(false);setJobs(old=>[v.job,...old.filter(j=>j.id!==v.job.id)]);setBalance(v.balance);setPrompt("")}
    catch(e){setError((e as Error).message)}finally{setBusy(false)}}
  async function open(j:Job){if(!session)return;try{const info=await call("jobs/"+j.id,session.access_token);if(currentUser.current===session.user.id)setJobs(old=>old.map(x=>x.id===j.id?{...info.job,result_until:Date.now()+270000}:x))}
    catch(e){setError((e as Error).message)}}
  return <div className="cloud-studio"><header><strong>Kadr Studio</strong><span>Pracownia online</span>{session&&<button onClick={()=>auth.current?.auth.signOut()}>Wyloguj</button>}</header><main>
    <h1>Pracownia obrazu i filmu</h1>
    {loading?<p>Sprawdzanie konfiguracji…</p>:!st?.configured?<section><h2>Konfiguracja hostingu</h2><p>Przed pierwszym zleceniem administrator musi połączyć Supabase i fal, włączyć produkcję i przydzielić kredyty.</p></section>:
    !session?<section><h2>Zaloguj się do pracowni</h2>
      <form onSubmit={login}>
        <label>E-mail<input type="email" value={email} required autoComplete="username" disabled={busy}
          onChange={e=>{setEmail(e.target.value);setLoginNotice("")}}/></label>
        <label><input type="checkbox" checked={emailLink} disabled={busy}
          onChange={e=>{setEmailLink(e.target.checked);setPass("");setError("");setLoginNotice("")}}/> Zaloguj się linkiem z e-maila</label>
        {!emailLink&&<label>Hasło<input type="password" value={pass} autoComplete="current-password" required onChange={e=>setPass(e.target.value)}/></label>}
        <button disabled={busy}>{emailLink?"Wyślij link do logowania":"Zaloguj"}</button>
        {loginNotice&&<p role="status">{loginNotice}</p>}
      </form>
    </section>:
    <><section><div className="cloud-heading"><h2>Nowe zlecenie</h2><span>{balance} kredytów</span></div><label>Generator<select value={operation} onChange={e=>{setOperation(e.target.value);setConfirm(false)}}>{st.operations.map(x=><option key={x.op} value={x.op}>{x.label}</option>)}</select></label><label>{operation==="txt2video"?"Opis filmu":"Opis obrazu"}<textarea rows={5} maxLength={1200} value={prompt} onChange={e=>{setPrompt(e.target.value);setConfirm(false)}}/></label>
    {offer&&<><p>{offer.details} · {offer.credits} kredyty · szacunek {offer.cost_usd.toFixed(2)} USD</p><label className="consent"><input type="checkbox" checked={confirm} onChange={e=>setConfirm(e.target.checked)}/> Akceptuję koszt i wysłanie tego opisu do fal.</label></>}
    <button disabled={!offer||busy||!confirm||!prompt.trim()||balance<(offer?.credits||0)} onClick={submit}>{operation==="txt2video"?"Wygeneruj film":"Wygeneruj obraz"}</button></section>
    <section><h2>Moje prace</h2>{!jobs.length&&<p>Gotowe pliki i stan zleceń pojawią się tutaj.</p>}{jobs.map(j=><article key={j.id}><strong>{j.prompt}</strong><p>{states[j.status]||j.status} · {j.credits} kredyty</p>{j.error&&<p>{j.error}</p>}{j.status==="done"&&(!j.result_url?<button onClick={()=>open(j)}>{j.op==="txt2video"?"Wczytaj film":"Wczytaj obraz"}</button>:j.op==="txt2video"?<video controls preload="metadata" playsInline src={j.result_url} aria-label={j.prompt} style={{maxWidth:"100%"}}/>:<a href={j.result_url} target="_blank" rel="noreferrer"><img src={j.result_url} alt={j.prompt}/></a>)}</article>)}</section></>}
    {error&&<p role="alert">{error}</p>}</main></div>
}
