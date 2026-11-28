"use client";
import {useEffect,useState, type FormEvent} from "react";
import {createClient, type Session, type SupabaseClient} from "@supabase/supabase-js";
import "./hosted.css";

type Settings = {account_configured:boolean, auth:{url:string, anonKey:string}};
type Job = {id:string, op:string, status:string, prompt:string, error?:string, result_url?:string};
type History = {balance:number, jobs:Job[]};
const states:Record<string,string> = {submitting:"Wysłane", queued:"W kolejce", running:"W trakcie", done:"Gotowe", failed:"Błąd", uncertain:"Status niepotwierdzony"};

async function read<T>(resource:string, token?:string): Promise<T> {
  const r = await fetch("/api/hosted/" + resource, {
    cache:"no-store", headers:token ? {Authorization:"Bearer " + token} : {}
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || "Serwer nie obsłużył żądania.");
  return data;
}

function Login({client}: {client: SupabaseClient}) {
  const [email,setEmail] = useState(""), [pass,setPass] = useState("");
  const [emailLink,setEmailLink] = useState(true), [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState(""), [error,setError] = useState("");
  async function login(e:FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try {
      if (emailLink) {
        const {error} = await client.auth.signInWithOtp({
          email:email.trim(), options:{shouldCreateUser:false, emailRedirectTo:window.location.origin}
        });
        if (error?.status === 429) setError("Odczekaj chwilę i spróbuj ponownie.");
        else if (error && error.code !== "otp_disabled" && error.code !== "user_not_found") {
          setError("Nie udało się wysłać linku do logowania. Spróbuj ponownie lub użyj hasła.");
        } else setNotice("Jeśli masz konto pod tym adresem, sprawdź pocztę i otwórz link do pracowni.");
      } else {
        const {error} = await client.auth.signInWithPassword({email:email.trim(), password:pass});
        if (error) setError("Logowanie nie powiodło się. Sprawdź dane konta.");
        else setPass("");
      }
    } catch { setError("Nie udało się połączyć z usługą logowania."); }
    finally { setBusy(false); }
  }
  return <section><h2>Archiwum konta</h2><p>Zaloguj się, aby sprawdzić zapisane saldo i wcześniejsze prace.</p>
    <form onSubmit={login}>
      <label>E-mail<input type="email" value={email} required autoComplete="username" disabled={busy}
        onChange={e=>{setEmail(e.target.value);setNotice("")}}/></label>
      <label><input type="checkbox" checked={emailLink} disabled={busy}
        onChange={e=>{setEmailLink(e.target.checked);setPass("");setError("");setNotice("")}}/> Zaloguj się linkiem z e-maila</label>
      {!emailLink && <label>Hasło<input type="password" value={pass} autoComplete="current-password" required onChange={e=>setPass(e.target.value)}/></label>}
      <button disabled={busy}>{emailLink ? "Wyślij link do logowania" : "Zaloguj"}</button>
      {notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
    </form></section>;
}

function Archive({token}: {token:string}) {
  const [history,setHistory] = useState<History|null>(null), [error,setError] = useState("");
  const [refresh,setRefresh] = useState(0);
  useEffect(()=>{
    let active = true;
    setError("");
    read<History>("jobs",token).then(data=>{if(active)setHistory(data)}).catch(e=>{if(active)setError(e.message)});
    return ()=>{active=false};
  },[token,refresh]);
  async function open(job:Job) {
    try {
      setError("");
      const result = await read<{job:Job}>("jobs/" + job.id,token);
      setHistory(previous=>previous && {...previous,jobs:previous.jobs.map(j=>j.id===job.id ? result.job : j)});
    } catch(e) { setError((e as Error).message); }
  }
  return <section><h2>Archiwum konta</h2>
    {history ? <><p>Saldo konta wynosi {history.balance} kredytów. Tworzenie na komputerze jest bezpłatne.</p>
      {history.jobs.length===0 && <p>Archiwum jest puste.</p>}
      {history.jobs.map(job=><article key={job.id}>
        <strong>{job.prompt}</strong><p>{states[job.status] || job.status}</p>
        {job.error && <p>{job.error}</p>}
        {job.status==="done" && <button onClick={()=>open(job)}>{job.result_url ? "Odśwież dostęp do pliku" : "Otwórz plik"}</button>}
        {job.result_url && (job.op==="txt2video" ? <video controls preload="metadata" src={job.result_url} aria-label={job.prompt}/> :
          <a href={job.result_url} target="_blank" rel="noreferrer"><img src={job.result_url} alt={job.prompt}/></a>)}
      </article>)}</> : !error && <p role="status">Wczytywanie archiwum…</p>}
    {error && <><p role="alert">{error}</p><button onClick={()=>setRefresh(n=>n+1)}>Odśwież archiwum</button></>}
  </section>;
}

export default function HostedStudio() {
  const [client,setClient] = useState<SupabaseClient|null>(null), [session,setSession] = useState<Session|null>(null);
  const [warning,setWarning] = useState("");
  useEffect(()=>{
    let active = true, unsubscribe:(()=>void)|undefined;
    if(new URLSearchParams(window.location.hash.slice(1)).get("error_code")==="otp_expired") {
      setWarning("Link do logowania wygasł lub został już użyty. Poproś o nowy link.");
    }
    read<Settings>("status").then(s=>{
      if (!active) return;
      if (!s.account_configured) {setWarning("Archiwum konta jest chwilowo niedostępne.");return;}
      const auth = createClient(s.auth.url,s.auth.anonKey);
      setClient(auth);
      const {data} = auth.auth.onAuthStateChange((_event,current)=>{if(active)setSession(current)});
      unsubscribe = ()=>data.subscription.unsubscribe();
    }).catch(()=>{if(active)setWarning("Archiwum konta jest chwilowo niedostępne.")});
    return ()=>{active=false;unsubscribe?.()};
  },[]);
  return <div className="cloud-studio"><header><strong>Kadr Studio</strong><span>Pracownia obrazu i filmu</span>
    {session && <button onClick={()=>client?.auth.signOut()}>Wyloguj</button>}</header><main>
    <section className="workstation"><h1>Twórz na swoim komputerze</h1>
      <p>Generuj obrazy, animuj ujęcia i montuj filmy lokalnie. Koszt generowania przez API wynosi 0 zł.</p>
      <p>Uruchom <strong>START.cmd</strong> w folderze Kadr Studio na komputerze z Windows. Następnie otwórz pracownię na tym samym komputerze.</p>
      <a className="launch" href="http://127.0.0.1:7877/" referrerPolicy="no-referrer">Otwórz lokalną pracownię</a>
    </section>
    {session ? <Archive key={session.user.id} token={session.access_token}/> : client && <Login client={client}/>}
    {warning && <p role="alert">{warning}</p>}
  </main></div>;
}
