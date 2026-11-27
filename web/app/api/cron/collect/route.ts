import {createHash, timingSafeEqual} from "node:crypto";
import {collectHostedPending} from "../../../../lib/hosted";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const privateHeaders = {"Cache-Control":"private, no-store"};
const digest = (value:string) => createHash("sha256").update(value).digest();

export async function GET(req:Request) {
  const key = process.env.CRON_SECRET;
  const supplied = req.headers.get("authorization") ?? "";
  if (!key || key.length < 32 || !timingSafeEqual(digest(supplied),digest("Bearer " + key))) {
    return Response.json({error:"Brak dostępu."},{status:401, headers:privateHeaders});
  }
  try {
    const result = await collectHostedPending(5);
    return Response.json(result,{headers:privateHeaders});
  } catch {
    return Response.json({error:"Odbiór wyników jest chwilowo niedostępny."},{status:503, headers:privateHeaders});
  }
}
