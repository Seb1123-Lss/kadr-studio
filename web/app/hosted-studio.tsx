"use client";
import {useCallback,useEffect,useRef,useState, type FormEvent} from "react";
import {createClient, type Session, type SupabaseClient} from "@supabase/supabase-js";
import "./hosted.css";

type Offer = {op:string, label:string, details:string, credits:number};
type Pack = {amount:number, currency:string, credits:number};
type Settings = {account_configured:boolean, sales_open:boolean, pack:Pack|null, operations:Offer[], auth:{url:string, anonKey:string}};
type Account = {role:"owner"|"customer", balance:number};
type Job = {id:string, op:string, status:string, prompt:string, error?:string, result_url?:string};
type History = {balance:number, jobs:Job[]};
const states:Record<string,string> = {submitting:"Wysyłanie", queued:"W kolejce", running:"W trakcie", done:"Gotowe", failed:"Błąd", uncertain:"Oczekuje na sprawdzenie"};
const amountPLN = (pack:Pack) => new Intl.NumberFormat("pl-PL",{style:"currency",currency:pack.currency.toUpperCase()}).format(pack.amount/100);
const plural = new Intl.PluralRules("pl");
function credits(value:number) {
  const form = plural.select(value);
  return value + " " + (form==="one" ? "kredyt" : form==="few" ? "kredyty" : "kredytów");
}

async function call<T>(resource:string, token?:string, body?:unknown): Promise<T> {
  const res = await fetch("/api/hosted/" + resource, {
    method:body ? "POST" : "GET", cache:"no-store",
    headers:{...(token && {Authorization:"Bearer " + token}), ...(body ? {"Content-Type":"application/json"} : {})},
    body:body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || "Serwer nie obsłużył żądania.");
  return data;
}

function Login({client, open}: {client: SupabaseClient; open:boolean}) {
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
          email:email.trim(), options:{shouldCreateUser:open, emailRedirectTo:window.location.origin}
        });
        if (error?.status === 429) setError("Odczekaj chwilę i spróbuj ponownie.");
        else if (error && error.code !== "otp_disabled" && error.code !== "user_not_found") {
          setError("Nie udało się wysłać linku do logowania. Spróbuj ponownie lub użyj hasła.");
        } else setNotice("Sprawdź pocztę. Link do pracowni otrzyma każdy zarejestrowany użytkownik.");
      } else {
        const {error} = await client.auth.signInWithPassword({email:email.trim(), password:pass});
        if (error) setError("Logowanie nie powiodło się. Sprawdź dane konta.");
        else setPass("");
      }
    } catch { setError("Nie udało się połączyć z usługą logowania."); }
    finally { setBusy(false); }
  }
  return <section><h2>{open ? "Wejdź do studia" : "Masz już konto?"}</h2><p>{open ? "Link z e-maila pozwoli Ci też założyć konto. Pierwsze zlecenie wymaga doładowania." : "Zaloguj się, aby otworzyć swój panel."}</p>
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


function CustomerTools({settings,token,balance,onJob,userId}: {
  settings:Settings; token:string; balance:number; onJob:()=>void; userId:string
}) {
  const [op,setOp] = useState(settings.operations[0]?.op ?? "");
  const [prompt,setPrompt] = useState(""), [consent,setConsent] = useState(false);
  const [busy,setBusy] = useState(false), [error,setError] = useState("");
  const guard = useRef(false), checkoutId = useRef("");
  const pending = useRef<{id:string,op:string,prompt:string}|null>(null);
  const storageKey = "kadr-pending-" + userId;
  useEffect(()=>{
    try {
      const prior = JSON.parse(sessionStorage.getItem(storageKey) || "null");
      if (prior && typeof prior.id==="string" && typeof prior.prompt==="string" && settings.operations.some(o=>o.op===prior.op)) {
        pending.current=prior; setOp(prior.op); setPrompt(prior.prompt);
      }
    } catch { /* Optional session storage. */ }
  },[storageKey,settings.operations]);
  const offer = settings.operations.find(o=>o.op===op), pack=settings.pack;
  async function buy() {
    if (guard.current || !pack) return;
    guard.current=true; setBusy(true); setError("");
    try {
      checkoutId.current ||= crypto.randomUUID();
      const session = await call<{url:string}>("checkout",token,{requestId:checkoutId.current});
      const dest = new URL(session.url);
      if (dest.origin!=="https://checkout.stripe.com") throw Error("Nieprawidłowy adres płatności.");
      window.location.assign(dest.href);
    } catch(e) {setError((e as Error).message); guard.current=false; setBusy(false);}
  }
  async function submit(e:FormEvent) {
    e.preventDefault();
    const text=prompt.trim();
    if (guard.current || !consent || !offer || balance<offer.credits || !text) return;
    guard.current=true; setBusy(true); setError("");
    if (!pending.current || pending.current.op!==op || pending.current.prompt!==text)
      pending.current={op,prompt:text,id:crypto.randomUUID()};
    try {
      try {sessionStorage.setItem(storageKey,JSON.stringify(pending.current))} catch {}
      await call("jobs",token,{op,prompt:text,confirm:true,expected_credits:offer.credits,request_id:pending.current.id});
      pending.current=null;
      try {sessionStorage.removeItem(storageKey)} catch {}
      setPrompt(""); setConsent(false); onJob();
    } catch(e) {setError((e as Error).message)}
    finally {guard.current=false; setBusy(false)}
  }
  return <section><h2>Nowe zlecenie</h2>
    <p>Na Twoim koncie <strong>{credits(balance)}</strong></p>
    {pack && <button className="launch" onClick={buy} disabled={busy}>Kup {credits(pack.credits)} za {amountPLN(pack)}</button>}
    {offer && <form onSubmit={submit}>
      <label>Co chcesz stworzyć?<select value={op} disabled={busy} onChange={e=>{setOp(e.target.value); setConsent(false)}}>
        {settings.operations.map(o=><option key={o.op} value={o.op}>{o.label} · {credits(o.credits)}</option>)}</select></label>
      <p>{offer.details}</p><label>Opis ujęcia<textarea rows={4} maxLength={1200} required disabled={busy}
        value={prompt} onChange={e=>{setPrompt(e.target.value);setConsent(false)}}/></label>
      <label><input type="checkbox" checked={consent} disabled={busy || balance<offer.credits} onChange={e=>setConsent(e.target.checked)}/>
        {" "}Zlecam generowanie przez fal za {credits(offer.credits)} z mojego salda.</label>
      <button disabled={busy || !consent || !prompt.trim() || balance<offer.credits}>Wygeneruj {op==="txt2video" ? "film" : "obraz"}</button>
      {balance<offer.credits && <p>Doładuj konto, aby uruchomić to zlecenie.</p>}
    </form>}{error && <p role="alert">{error}</p>}</section>;
}

function StudioAccount({session,settings}: {session:Session; settings:Settings}) {
  const token = session.access_token;
  const [account,setAccount] = useState<Account|null>(null), [jobs,setJobs] = useState<Job[]>([]);
  const [error,setError] = useState(""), [refresh,setRefresh] = useState(0);
  const [returned,setReturned] = useState<string|null>(null);
  const nextJob = useRef(0);
  const reload = useCallback(()=>setRefresh(n=>n+1),[]);
  useEffect(()=>{setReturned(new URLSearchParams(location.search).get("platnosc"))},[]);
  useEffect(()=>{
    let active=true, timer:ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const a = await call<Account>("account",token);
        if (!active) return;
        setAccount(a);
        const h = await call<History>("jobs",token);
        if (!active) return;
        const queued=h.jobs.filter(j=>["queued","running","submitting"].includes(j.status));
        if (a.role==="customer" && queued.length) {
          const pending=queued[nextJob.current++ % queued.length];
          const update=await call<{job:Job,balance:number}>("jobs/"+pending.id,token);
          if (!active) return;
          Object.assign(pending,update.job); setAccount({...a,balance:update.balance});
        }
        setJobs(old=>h.jobs.map(j=>({...j,result_url:j.result_url ?? old.find(o=>o.id===j.id)?.result_url})));
        setError("");
        if (queued.length && a.role==="customer") timer=setTimeout(read,6000);
      } catch(e) {if (active) setError((e as Error).message)}
    }
    void read();
    return ()=>{active=false; clearTimeout(timer)};
  },[token,settings.sales_open,refresh]);
  async function open(id:string) {
    try {
      const data=await call<{job:Job}>("jobs/"+id,token);
      setJobs(old=>old.map(j=>j.id===id ? data.job : j)); setError("");
    } catch(e) {setError((e as Error).message)}
  }
  const owner=account?.role==="owner";
  return <>
    {owner && <section className="workstation"><h2>Twoja prywatna pracownia</h2>
      <p>Agenci działają na Twoim komputerze. Każda generacja kosztuje 0 zł w opłatach za API.</p>
      <p>Uruchom <strong>START.cmd</strong> na swoim komputerze z Windows.</p>
      <a className="launch" href="http://127.0.0.1:7877/" referrerPolicy="no-referrer">Otwórz moją pracownię</a></section>}
    {account?.role==="customer" && settings.sales_open && <CustomerTools settings={settings} token={token}
      balance={account.balance} userId={session.user.id} onJob={reload}/>}
    {account && <section><div className="account-heading"><h2>Moje prace</h2><button onClick={reload}>Odśwież</button></div>
      {returned==="przyjeto" && account.role==="customer" && <p role="status">Saldo zmieni się po potwierdzeniu wpłaty przez operatora. Możesz je odświeżyć.</p>}
      {returned==="anulowano" && account.role==="customer" && <p role="status">Zamknięto formularz płatności.</p>}
      {!settings.sales_open && account.role==="customer" && <p>Zakup kredytów i nowe zlecenia są obecnie zamknięte.</p>}
      {jobs.length===0 && <p>Brak zapisanych zleceń online.</p>}
      {jobs.map(j=><article key={j.id}><strong>{j.prompt}</strong><p>{states[j.status] || j.status}</p>
        {j.error && <p>{j.error}</p>}{j.status==="done" && <button onClick={()=>open(j.id)}>{j.result_url ? "Odśwież dostęp do pliku" : "Otwórz plik"}</button>}
        {j.result_url && (j.op==="txt2video" ? <video controls playsInline src={j.result_url} aria-label={j.prompt}/> :
          <a href={j.result_url} target="_blank" rel="noreferrer"><img src={j.result_url} alt={j.prompt}/></a>)}</article>)}</section>}
    {!account && !error && <p role="status">Otwieranie konta…</p>}
    {error && <section><p role="alert">{error}</p><button onClick={reload}>Spróbuj ponownie</button></section>}</>;
}

export default function HostedStudio() {
  const [client,setClient]=useState<SupabaseClient|null>(null), [session,setSession]=useState<Session|null>(null);
  const [settings,setSettings]=useState<Settings|null>(null), [warning,setWarning]=useState("");
  useEffect(()=>{
    let active=true, unsubscribe:(()=>void)|undefined;
    if(new URLSearchParams(window.location.hash.slice(1)).get("error_code")==="otp_expired")
      setWarning("Link do logowania wygasł. Poproś o nowy link.");
    call<Settings>("status").then(s=>{
      if(!active)return;
      setSettings(s);
      if(!s.account_configured){setWarning("Logowanie jest chwilowo niedostępne.");return}
      const auth=createClient(s.auth.url,s.auth.anonKey); setClient(auth);
      const {data}=auth.auth.onAuthStateChange((_event,current)=>{if(active)setSession(current)});
      unsubscribe=()=>data.subscription.unsubscribe();
    }).catch(()=>{if(active)setWarning("Nie udało się połączyć ze studiem. Odśwież stronę.")});
    return ()=>{active=false;unsubscribe?.()};
  },[]);
  return <div className="cloud-studio"><header><strong>Kadr Studio</strong><span>Pracownia obrazu i filmu</span>
    {session && <button onClick={()=>client?.auth.signOut()}>Wyloguj</button>}</header><main>
    <div className="cloud-intro"><h1>{session ? "Twoje studio" : "Studio obrazu i filmu"}</h1>
      {!session && (settings?.sales_open ? <p>Wybierz pakiet kredytów i twórz obrazy lub krótkie filmy. Koszt ujęcia zobaczysz przed zleceniem.</p> :
        <p>Publiczna pracownia jest w przygotowaniu. Sprzedaż kredytów i generowanie dla nowych użytkowników są zamknięte.</p>)}</div>
    {session && settings ? <StudioAccount key={session.user.id} session={session} settings={settings}/> :
      client && <Login client={client} open={settings?.sales_open ?? false}/>}
    {!settings && !warning && <p role="status">Łączenie ze studiem…</p>}{warning && <p role="alert">{warning}</p>}
  </main></div>;
}
