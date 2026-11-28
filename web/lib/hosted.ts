import "server-only";

const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const BUCKET = "kadr-results";
const noCache = {"Cache-Control":"private, no-store", Vary:"Authorization"};
const jobFields = "id,op,prompt,status,credits,created_at,error";

interface Job {
  id: string;
  op: "txt2img" | "txt2video";
  prompt: string;
  status: string;
  credits: number;
  created_at: string;
  error: string | null;
  result_path?: string | null;
}

interface Config { url: string; anon: string; service: string }

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const unavailable = () => new HttpError(503, "Archiwum konta jest chwilowo niedostępne.");
const hidden = () => new HttpError(404, "Nie znaleziono zadania.");

function publicKey(key: string) {
  if (key.startsWith("sb_publishable_")) return true;
  try { return JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString("utf8")).role === "anon"; }
  catch { return false; }
}

function config(): Config | null {
  const url = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const anon = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || "";
  const service = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  } catch { return null; }
  return process.env.KADR_HOSTED_ENABLED === "1" && publicKey(anon) && service && anon !== service
    ? {url, anon, service} : null;
}

async function call(url: string, init: RequestInit = {}) {
  return fetch(url, {cache:"no-store", redirect:"error", ...init, signal:AbortSignal.timeout(13000)});
}

async function owner(req: Request, cfg: Config) {
  const token = req.headers.get("authorization") || "";
  if (!/^Bearer [^\s]+$/.test(token) || token.length > 9000) throw new HttpError(401, "Zaloguj się do studia.");
  const res = await call(cfg.url + "/auth/v1/user", {headers:{apikey:cfg.anon, Authorization:token}});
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
    const [bucket, wallets] = await Promise.all([
      call(cfg.url + "/storage/v1/bucket/" + BUCKET, {headers:admin(cfg)}),
      call(cfg.url + "/rest/v1/kadr_wallets?select=user_id&limit=0", {headers:admin(cfg)})
    ]);
    return bucket.ok && wallets.ok && (await bucket.json()).public === false;
  } catch { return false; }
}

async function rows<T>(cfg: Config, query: string): Promise<T[]> {
  const response = await call(cfg.url + "/rest/v1/" + query, {headers:admin(cfg)});
  if (!response.ok) throw unavailable();
  return response.json();
}

async function existingJob(cfg: Config, user: string, id: string) {
  if (!UUID.test(id)) throw hidden();
  const [job] = await rows<Job>(cfg, "kadr_jobs?select=" + jobFields + ",result_path&user_id=eq." + user + "&id=eq." + id);
  if (!job) throw hidden();
  const {result_path, ...record} = job;
  if (job.status !== "done") return record;
  const key = user + "/" + id + (job.op === "txt2video" ? ".mp4" : ".jpg");
  if (result_path !== key) throw unavailable();
  const res = await call(cfg.url + "/storage/v1/object/sign/" + BUCKET + "/" + key, {
    method:"POST", headers:{...admin(cfg), "Content-Type":"application/json"}, body:JSON.stringify({expiresIn:300})
  });
  if (!res.ok) throw unavailable();
  const {signedURL} = await res.json();
  if (typeof signedURL !== "string" || !signedURL.startsWith("/object/sign/" + BUCKET + "/" + key + "?")) throw unavailable();
  return {...record, result_url:cfg.url + "/storage/v1" + signedURL};
}

export async function hosted(req: Request, path: string[]) {
  try {
    // Retired clients can still submit a confirmed order after loading this app in another tab.
    if (req.method !== "GET") throw new HttpError(403, "Generowanie jest dostępne w bezpłatnej pracowni na komputerze.");
    const [resource, id] = path;
    const cfg = config();
    if (resource === "status" && path.length === 1) {
      const account = !!cfg && await ready(cfg);
      return Response.json({
        mode:"local-only", configured:false, operations:[], account_configured:account,
        auth:{url:account ? cfg.url : "", anonKey:account ? cfg.anon : ""}
      }, {headers:noCache});
    }
    if (resource !== "jobs" || path.length > 2) throw hidden();
    if (!cfg) throw unavailable();
    const user = await owner(req,cfg);
    if (!await ready(cfg)) throw unavailable();
    const [wallets, record] = await Promise.all([
      rows<{balance:number}>(cfg, "kadr_wallets?select=balance&user_id=eq." + user),
      id ? existingJob(cfg,user,id) : rows<Job>(cfg,"kadr_jobs?select=" + jobFields + "&user_id=eq." + user + "&order=created_at.desc&limit=40")
    ]);
    return Response.json({balance:wallets[0]?.balance ?? 0, [id ? "job" : "jobs"]:record}, {headers:noCache});
  } catch (err) {
    const issue = err instanceof HttpError ? err : unavailable();
    return Response.json({error:issue.message}, {status:issue.status, headers:noCache});
  }
}
