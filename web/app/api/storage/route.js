import { z } from "zod";
import { createClient } from "@supabase/supabase-js";
import { CORE, coreJSON, denied, failure, fileURL, jobId, localRequest } from "../../../lib/local";

function settings() {
  const url = process.env.KADR_SUPABASE_URL;
  const key = process.env.KADR_SUPABASE_SERVICE_ROLE;
  const bucket = process.env.KADR_SUPABASE_PRIVATE_BUCKET;
  return url && key && bucket ? {url,key,bucket} : null;
}
export function GET(request) {
  return localRequest(request,false)
    ? Response.json({configured:!!settings(),bucket:settings()?.bucket || null})
    : denied();
}
export async function POST(request) {
  if (!localRequest(request)) return denied();
  try {
    const { id, file } = z.object({id:jobId, file:z.string().min(1).max(220), confirm:z.literal(true)}).parse(await request.json());
    const conf = settings();
    if (!conf) return failure(new Error("Przypisz prywatny bucket i klucz Supabase po stronie serwera."), 409);
    const url = new URL(conf.url);
    if (url.protocol !== "https:" && !["localhost","127.0.0.1"].includes(url.hostname)) throw new Error("Supabase wymaga HTTPS.");
    const job = await coreJSON("/api/jobs/"+id);
    if (job.status !== "done" || !job.result.files.includes(file)) throw new Error("Brak gotowego pliku w tym zadaniu.");
    const client = createClient(url.toString(), conf.key,{auth:{persistSession:false,autoRefreshToken:false}});
    const bucket = await client.storage.getBucket(conf.bucket);
    if (bucket.error || !bucket.data || bucket.data.public !== false) throw new Error("Nie potwierdzono prywatności wskazanego bucketu.");
    const response = await fetch(CORE+fileURL(id,file), {cache:"no-store"});
    const size = Number(response.headers.get("content-length"));
    if (!response.ok || !size || size > 50*1024*1024) throw new Error("Kopia jednego pliku może mieć do 50 MB.");
    const key = "kadr-studio/"+id+"/"+file;
    const uploaded = await client.storage.from(conf.bucket).upload(key,await response.arrayBuffer(),{
      contentType:response.headers.get("content-type")||"application/octet-stream",upsert:false
    });
    if (uploaded.error) throw new Error("Supabase odrzucił zapis. Sprawdź połączenie, limit i istniejące kopie.");
    return Response.json({path:key,bucket:conf.bucket});
  } catch (error) { return failure(error); }
}
