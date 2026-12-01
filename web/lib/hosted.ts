import "server-only";
import {createCheckout, offer} from "./purchases";

const QUEUE = "https://queue.fal.run/";
type Operation = "txt2img" | "txt2video";
const offers = {
  txt2img:{op:"txt2img",label:"FLUX 1.1 Pro",details:"Obraz JPEG · 512 × 512 px",credits:4,cost_usd:0.04},
  txt2video:{op:"txt2video",label:"Kling 3 Standard",details:"Film MP4 · 5 s · 16:9 · bez dźwięku",credits:42,cost_usd:0.42}
};
const model = {txt2img:"fal-ai/flux-pro/v1.1",txt2video:"fal-ai/kling-video/v3/standard/text-to-video"};
const app = {txt2img:"fal-ai/flux-pro",txt2video:"fal-ai/kling-video"};
const formats = {txt2img:{ext:".jpg",mime:"image/jpeg",limit:6*1024*1024},txt2video:{ext:".mp4",mime:"video/mp4",limit:48*1024*1024}};
function isOperation(op: unknown): op is Operation { return op === "txt2img" || op === "txt2video"; }
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const BUCKET = "kadr-results";

type Stage = "submitting" | "queued" | "running" | "done" | "failed" | "uncertain";
interface Job {
  id: string; user_id: string; request_id: string; op: Operation; prompt: string;
  status: Stage; credits: number; created_at: string; updated_at: string;
  provider_id: string | null; result_path: string | null; error: string | null; customer_paid: boolean;
}
interface Config { url: string; anon: string; service: string; fal: string }
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const unavailable = () => new HttpError(503, "Usługa chmurowa jest obecnie niedostępna.");
const hidden = () => new HttpError(404, "Nie znaleziono zadania.");
const jsonHeaders = { "Content-Type": "application/json" };

function publicKey(key: string) {
  if (key.startsWith("sb_publishable_")) return true;
  try { return JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString("utf8")).role === "anon"; }
  catch { return false; }
}
function config(): Config | null {
  const url = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const anon = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "";
  const service = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const fal = process.env.FAL_KEY || "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  } catch { return null; }
  return process.env.KADR_HOSTED_ENABLED === "1" && publicKey(anon) && service && anon !== service
    ? { url, anon, service, fal } : null;
}
async function call(url: string, init: RequestInit = {}) {
  return fetch(url, { cache: "no-store", redirect: "error", ...init, signal: AbortSignal.timeout(13000) });
}
async function limited(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) throw new HttpError(400, "Brak danych.");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > limit) {
        await reader.cancel();
        throw new HttpError(413, "Przekroczono rozmiar pliku lub żądania.");
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}
async function authenticatedUser(req: Request, cfg: Config) {
  const token = req.headers.get("authorization") || "";
  if (!/^Bearer [^\s]+$/.test(token) || token.length > 9000) throw new HttpError(401, "Zaloguj się do studia.");
  const res = await call(cfg.url + "/auth/v1/user", { headers: { apikey: cfg.anon, Authorization: token } });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new HttpError(401, "Sesja wygasła. Zaloguj się ponownie.");
    throw unavailable();
  }
  const data = await res.json();
  if (!UUID.test(data.id) || data.is_anonymous === true) throw new HttpError(401, "Wymagane jest konto użytkownika.");
  return String(data.id);
}
function admin(cfg: Config): Record<string,string> {
  if (cfg.service.startsWith("sb_secret_")) return {apikey:cfg.service};
  return {apikey:cfg.service, Authorization:"Bearer " + cfg.service};
}
async function ready(cfg: Config) {
  try {
    const [bucket, tables] = await Promise.all([
      call(cfg.url + "/storage/v1/bucket/" + BUCKET, {headers:admin(cfg)}),
      call(cfg.url + "/rest/v1/kadr_jobs?select=customer_paid&limit=0", {headers:admin(cfg)})
    ]);
    if (!bucket.ok || !tables.ok) return false;
    const info = await bucket.json();
    return info.public === false && Number(info.file_size_limit)>=formats.txt2video.limit
      && info.allowed_mime_types?.includes("image/jpeg") && info.allowed_mime_types?.includes("video/mp4");
  } catch { return false; }
}
async function store<T>(cfg: Config, path: string, params?: unknown): Promise<T> {
  const res = await call(cfg.url + "/rest/v1/" + path, {
    method: params === undefined ? "GET" : "POST",
    headers: { ...admin(cfg), ...jsonHeaders }, body: params === undefined ? undefined : JSON.stringify(params)
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    switch (detail.message) {
      case "insufficient_credits": throw new HttpError(402, "Za mało kredytów.");
      case "owner_local_only": throw new HttpError(403, "Twoja bezpłatna pracownia działa na Twoim komputerze.");
      case "payment_review": throw new HttpError(403, "Płatność wymaga wyjaśnienia. Skontaktuj się z obsługą.");
      case "rate_limit": throw new HttpError(429, "Limit 5 nowych generacji na minutę. Spróbuj później.");
      case "invalid_offer": throw new HttpError(400,"Cena operacji uległa zmianie. Odśwież wycenę.");
      case "request_conflict": throw new HttpError(409, "Ten identyfikator dotyczy innego opisu.");
      case "not_found": throw hidden();
      default: throw unavailable();
    }
  }
  return res.json();
}
async function balance(cfg: Config, user: string) {
  return store<number>(cfg, "rpc/kadr_customer_balance", {p_user:user});
}
async function operatorId(cfg: Config) {
  const rows = await store<{user_id:string}[]>(cfg,"kadr_operator?select=user_id&limit=1");
  if (rows.length !== 1 || !UUID.test(rows[0].user_id)) throw unavailable();
  return rows[0].user_id;
}
function creditPack(cfg: Config) {
  if (process.env.KADR_CUSTOMER_SALES_ENABLED !== "1" || !cfg.fal) return null;
  return offer();
}
async function update(cfg: Config, job: Job, status: Stage, fields: Record<string, string> = {}) {
  return store<Job>(cfg, "rpc/kadr_update", { p_user: job.user_id, p_job: job.id, p_next: status, ...fields });
}
async function expose(cfg: Config, j: Job, sign = false) {
  const result: Record<string, unknown> = { id:j.id, op:j.op, prompt:j.prompt, status:j.status, credits:j.credits, created_at:j.created_at, error:j.error };
  if (sign && j.status === "done") {
    const key = j.user_id + "/" + j.id + formats[j.op].ext;
    if (j.result_path !== key) throw unavailable();
    const res = await call(cfg.url + "/storage/v1/object/sign/" + BUCKET + "/" + key, {
      method: "POST", headers: { ...admin(cfg), ...jsonHeaders }, body: JSON.stringify({expiresIn:300})
    });
    if (!res.ok) throw unavailable();
    const { signedURL } = await res.json();
    if (typeof signedURL !== "string" || !signedURL.startsWith("/object/sign/" + BUCKET + "/" + key + "?")) throw unavailable();
    result.result_url = cfg.url + "/storage/v1" + signedURL;
  }
  return result;
}
async function jsonBody(req: Request) {
  if (!(req.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) throw new HttpError(415, "Wymagany jest JSON.");
  try { return JSON.parse((await limited(req.body, 12000)).toString("utf8")); }
  catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, "Niepoprawny JSON."); }
}
async function submit(cfg: Config, user: string, req: Request) {
  const body = await jsonBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.prompt !== "string"
      || !body.prompt.trim() || body.prompt.trim().length > 1200 || typeof body.request_id !== "string"
      || !UUID.test(body.request_id) || !isOperation(body.op) || body.confirm !== true || body.expected_credits !== offers[body.op as Operation].credits) {
    throw new HttpError(400, "Podaj opis do 1200 znaków i zatwierdź koszt wybranej operacji.");
  }
  const op: Operation=body.op;
  const prompt=body.prompt.trim();
  const reserved = await store<{job:Job,balance:number,dispatch:boolean}>(cfg, "rpc/kadr_customer_reserve",
    {p_user:user,p_request:body.request_id,p_prompt:prompt,p_op:op,p_expected_credits:body.expected_credits});
  let job = reserved.job;
  if (reserved.dispatch) {
    if (job.customer_paid !== true || job.user_id !== user || job.op !== op) throw unavailable();
    let response: Response | undefined;
    try {
      const input = op === "txt2img"
        ? {prompt,image_size:{width:512,height:512},num_images:1,output_format:"jpeg",enable_safety_checker:true}
        : {prompt,duration:"5",aspect_ratio:"16:9",generate_audio:false,enable_safety_checker:true};
      response = await call(QUEUE + model[op], {method:"POST",headers:{Authorization:"Key "+cfg.fal,...jsonHeaders},body:JSON.stringify(input)});
    } catch { /* A missing receipt cannot prove that fal rejected the request. */ }
    if (response && [400,401,402,403,404,413,422,429].includes(response.status)) {
      job = await update(cfg, job, "failed", {p_error:"Dostawca odrzucił zlecenie. Zwrócono kredyty."});
    } else {
      const receipt = response?.ok ? await response.json().catch(() => null) : null;
      job = receipt && typeof receipt.request_id === "string" && UUID.test(receipt.request_id)
        ? await update(cfg, job, "queued", {p_provider:receipt.request_id})
        : await update(cfg, job, "uncertain", {p_error:"Niepewny odbiór przez dostawcę. Wymagane jest sprawdzenie historii fal."});
    }
  }
  return { job:await expose(cfg,job), balance:await balance(cfg,user) };
}
type Box = {type:string, data:number, end:number};
function boxes(bytes: Buffer, start: number, end: number): Box[] {
  const result: Box[]=[];
  let pos=start;
  while (pos<end && result.length<5000) {
    if (pos+8>end) return [];
    let size=bytes.readUInt32BE(pos), header=8;
    if (size===1) {
      if (pos+16>end) return [];
      const big=bytes.readBigUInt64BE(pos+8);
      if (big>BigInt(end-pos)) return [];
      size=Number(big); header=16;
    } else if (size===0) size=end-pos;
    if (size<header || size>end-pos) return [];
    result.push({type:bytes.toString("ascii",pos+4,pos+8),data:pos+header,end:pos+size});
    pos+=size;
  }
  return pos===end ? result : [];
}
function fiveSecondMp4(bytes: Buffer) {
  const top=boxes(bytes,0,bytes.length);
  const ftyp=top.find(b=>b.type==="ftyp"), moov=top.find(b=>b.type==="moov");
  if (!ftyp || !moov || ftyp.end-ftyp.data<8 || !top.some(b=>b.type==="mdat"&&b.end>b.data)) return false;
  const brands=bytes.toString("latin1",ftyp.data,ftyp.end);
  if (!/isom|iso[2-9]|mp4[12]|avc1/.test(brands)) return false;
  const movie=boxes(bytes,moov.data,moov.end), mvhd=movie.find(b=>b.type==="mvhd");
  if (!mvhd || mvhd.end-mvhd.data<20) return false;
  const v=bytes[mvhd.data];
  if (v!==0 && v!==1 || v===1 && mvhd.end-mvhd.data<32) return false;
  const scale=bytes.readUInt32BE(mvhd.data+(v===1?20:12));
  const duration=v===1?Number(bytes.readBigUInt64BE(mvhd.data+24)):bytes.readUInt32BE(mvhd.data+16);
  if (!scale || Math.abs(duration/scale-5)>.65) return false;
  return movie.filter(b=>b.type==="trak").some(track=>{
    const mdia=boxes(bytes,track.data,track.end).find(b=>b.type==="mdia");
    if (!mdia) return false;
    const h=boxes(bytes,mdia.data,mdia.end).find(b=>b.type==="hdlr");
    return !!h && h.end-h.data>=12 && bytes.toString("ascii",h.data+8,h.data+12)==="vide";
  });
}
async function importMedia(cfg: Config, job: Job, url: string) {
  const src = new URL(url);
  const falHost=src.hostname==="fal.media" || src.hostname.endsWith(".fal.media");
  const falBucket=src.hostname==="storage.googleapis.com" && src.pathname.startsWith("/falserverless/");
  if (src.protocol!=="https:" || src.port || src.username || src.password || !(falHost || falBucket)) throw unavailable();
  const format=formats[job.op];
  const download=await call(src.toString());
  const mime=(download.headers.get("content-type")||"").split(";")[0].trim().toLowerCase();
  if (!download.ok || Number(download.headers.get("content-length"))>format.limit ||
      (mime && mime!==format.mime && mime!=="application/octet-stream")) throw unavailable();
  const data=await limited(download.body,format.limit);
  if (job.op==="txt2video") {
    if (!fiveSecondMp4(data)) throw unavailable();
  } else if (data.length<4 || data[0]!==255 || data[1]!==216 || data[2]!==255 ||
             data[data.length-2]!==255 || data[data.length-1]!==217) throw unavailable();
  const key=job.user_id+"/"+job.id+format.ext;
  const put=await call(cfg.url+"/storage/v1/object/"+BUCKET+"/"+key,{
    method:"POST",headers:{...admin(cfg),"Content-Type":format.mime,"x-upsert":"true"},body:new Uint8Array(data)
  });
  if (!put.ok) throw unavailable();
  return update(cfg,job,"done",{p_path:key});
}
async function collect(cfg: Config, user: string, id: string, customer: boolean) {
  if (!UUID.test(id)) throw hidden();
  const rows = await store<Job[]>(cfg,"kadr_jobs?select=*&user_id=eq." + user + "&id=eq." + id);
  let job = rows[0];
  if (!job) throw hidden();
  // Only reservations from the paid ledger can contact a provider during collection.
  if (job.customer_paid !== true || !customer || !cfg.fal) return job;
  if (job.status === "submitting" && Date.parse(job.updated_at) < Date.now()-90000) {
    job = await update(cfg,job,"uncertain",{p_error:"Brak potwierdzenia odbioru. Sprawdź historię fal przed rozliczeniem."});
  }
  if ((job.status === "queued" || job.status === "running") && job.provider_id && UUID.test(job.provider_id)) {
    const claim = await store<boolean>(cfg,"rpc/kadr_claim_poll",{p_user:user,p_job:id});
    if (claim) {
      const url = QUEUE + app[job.op] + "/requests/" + job.provider_id;
      const headers = {Authorization:"Key " + cfg.fal};
      const check = await call(url + "/status", {headers});
      if (!check.ok) throw unavailable();
      const state = await check.json();
      if (state.status === "IN_PROGRESS") job = await update(cfg,job,"running");
      if (state.status === "COMPLETED") {
        if (state.error || state.error_type) {
          job = await update(cfg,job,"failed",{p_error:"Dostawca zakończył generację błędem. Zwrócono kredyty."});
        } else {
          const res = await call(url,{headers});
          if (res.status === 422) return update(cfg,job,"failed",{p_error:"Dostawca odrzucił wynik. Zwrócono kredyty."});
          if (!res.ok) throw unavailable();
          const payload=await res.json();
          const media=job.op==="txt2video"?payload.video:payload.images?.[0];
          if (!media || typeof media.url!=="string") throw unavailable();
          job=await importMedia(cfg,job,media.url);
        }
      }
    }
  }
  return job;
}
export async function collectHostedPending(limit=5) {
  const cfg=config();
  const counts={checked:0,completed:0,failed:0,pending:0};
  if (!cfg || !cfg.fal) return counts;
  if (!await ready(cfg)) throw unavailable();
  const operator=await operatorId(cfg);
  const size=Number.isFinite(limit)?Math.max(1,Math.min(5,Math.floor(limit))):5;
  const now=new Date().toISOString();
  const stale=new Date(Date.now()-90000).toISOString();
  const filter=encodeURIComponent(`(and(status.in.(queued,running),or(next_poll.is.null,next_poll.lte.${now})),and(status.eq.submitting,updated_at.lt.${stale}))`);
  const jobs=await store<{id:string,user_id:string}[]>(cfg,
    "kadr_jobs?select=id,user_id&customer_paid=eq.true&user_id=neq."+operator+"&or="+filter+"&order=next_poll.asc.nullsfirst,created_at.asc&limit="+size);
  for (let i=0;i<jobs.length;i+=2) {
    const results=await Promise.allSettled(jobs.slice(i,i+2).map(j=>collect(cfg,j.user_id,j.id,j.user_id !== operator)));
    for (const res of results) {
      counts.checked++;
      if (res.status==="rejected" || res.value.status==="failed" || res.value.status==="uncertain") counts.failed++;
      else if (res.value.status==="done") counts.completed++;
      else counts.pending++;
    }
  }
  return counts;
}
export async function hosted(req: Request, path: string[]) {
  const noCache = {"Cache-Control":"private, no-store","Vary":"Authorization"};
  try {
    const cfg = config();
    const [resource,id] = path;
    if (req.method === "GET" && resource === "status" && path.length === 1) {
      const account = !!cfg && await ready(cfg) && !!await operatorId(cfg).catch(()=>null);
      const pack = account && cfg ? creditPack(cfg) : null;
      return Response.json({
        mode:"owner-local-customers-prepaid", configured:!!pack, sales_open:!!pack, account_configured:account,
        auth:{url:account && cfg ? cfg.url : "",anonKey:account && cfg ? cfg.anon : ""},
        pack,operations:pack ? Object.values(offers) : []
      }, {headers:noCache});
    }
    if (!cfg) throw unavailable();
    const user = await authenticatedUser(req,cfg);
    const operator = await operatorId(cfg);
    const customer = user !== operator;
    const accountBalance = () => customer ? balance(cfg,user) : Promise.resolve(0);
    let result;
    if (resource === "account" && path.length === 1 && req.method === "GET") {
      result = {role:customer ? "customer" : "owner",balance:await accountBalance()};
    } else if (path.length === 1 && (resource === "jobs" || resource === "checkout") && req.method === "POST") {
      if (!customer) throw new HttpError(403,"Twoja bezpłatna pracownia działa na Twoim komputerze.");
      if (!creditPack(cfg) || !await ready(cfg)) throw new HttpError(503,"Sprzedaż i nowe generacje są teraz zamknięte.");
      if (resource === "jobs") result = await submit(cfg,user,req);
      else {
        const body = await jsonBody(req);
        if (typeof body?.requestId !== "string" || !UUID.test(body.requestId)) throw new HttpError(400,"Nieprawidłowy identyfikator zakupu.");
        const review = await store<boolean>(cfg,"rpc/kadr_payment_review",{p_user:user});
        if (review !== false) throw new HttpError(403,"Płatność wymaga wyjaśnienia. Skontaktuj się z obsługą.");
        result = await createCheckout(user,body.requestId);
      }
    } else if (resource === "jobs" && path.length <= 2 && req.method === "GET") {
      if (!await ready(cfg)) throw unavailable();
      if (id) {
        const job = await collect(cfg,user,id,customer);
        result = {job:await expose(cfg,job,true),balance:await accountBalance()};
      } else {
        const [credit,jobs] = await Promise.all([accountBalance(),store<Job[]>(cfg,
          "kadr_jobs?select=id,user_id,op,prompt,status,credits,created_at,error&user_id=eq." + user + "&order=created_at.desc&limit=40")]);
        result={balance:credit,jobs:await Promise.all(jobs.map(j=>expose(cfg,j)))};
      }
    } else throw hidden();
    return Response.json(result,{headers:noCache});
  } catch (err) {
    const issue = err instanceof HttpError ? err : unavailable();
    return Response.json({error:issue.message},{status:issue.status,headers:noCache});
  }
}
