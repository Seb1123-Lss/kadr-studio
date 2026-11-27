import { z } from "zod";

export const intent = z.enum(["ask","plan","copilot","txt2img","video","voice","revise"]);
export type Intent = z.infer<typeof intent>;
export const intentTool = z.object({operation:intent});
export const chatInput = z.object({
  prompt:z.string().trim().min(1).max(3500),
  mode:z.enum(["auto",...intent.options]).default("auto"),
  requestId:z.uuid(), archive:z.boolean().optional(),
  plan:z.object({shots:z.array(z.object({}).passthrough()).min(1).max(20)}).passthrough().optional(),
  reference:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  history:z.array(z.object({role:z.enum(["user","assistant"]),content:z.string().max(1500)})).max(6).default([]),
});
export type ChatInput = z.infer<typeof chatInput>;

