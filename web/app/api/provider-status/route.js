import { createFalClient } from "@fal-ai/client";
import { z } from "zod";
import { coreJSON, denied, failure, jobId, localRequest } from "../../../lib/local";

export async function POST(request) {
  if (!localRequest(request)) return denied();
  try {
    const { id } = z.object({id:jobId}).parse(await request.json());
    const job = await coreJSON("/api/jobs/"+id);
    const models = {flux:"fal-ai/flux-pro/v1.1",kling:"fal-ai/kling-video/v3/standard/image-to-video"};
    if (!models[job.params.provider] || !job.result.request_id) throw new Error("To zadanie nie ma zapisanego identyfikatora fal.");
    if (!process.env.FAL_KEY) return failure(new Error("Brak klucza fal na serwerze studia."),409);
    const fal = createFalClient({credentials:process.env.FAL_KEY});
    const state = await fal.queue.status(models[job.params.provider],{requestId:job.result.request_id,logs:false});
    return Response.json({status:state.status});
  } catch (error) { return failure(error); }
}
