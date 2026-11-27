import { hosted } from "../../../../lib/hosted";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Context = {params: Promise<{path?: string[]}>};
export async function GET(request: Request, context: Context) {
  return hosted(request, (await context.params).path ?? []);
}
export const POST = GET;
