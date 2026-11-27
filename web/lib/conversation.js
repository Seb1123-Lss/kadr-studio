import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { generateText, streamText, Output, tool } from "ai";
import { z } from "zod";
import { createOpenAI } from "@ai-sdk/openai";
import { intentTool } from "./contracts";

let busy = false;
async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

// Use the same GGUF and local llama.cpp executable as the Python director. Release RAM after replying.
async function withModel(execute) {
  if (busy) throw new Error("Model odpowiada już w innej rozmowie. Spróbuj za chwilę.");
  const exe = process.env.KADR_LLAMA_EXE, model = process.env.KADR_LLM_MODEL;
  if (!exe || !model) throw new Error("Ustaw lokalne ścieżki KADR_LLAMA_EXE i KADR_LLM_MODEL lub uruchom studio przez start-web.ps1.");
  busy = true;
  let proc;
  try {
    const port = await freePort();
    const key = randomUUID(), base = "http://127.0.0.1:" + port;
    proc = spawn(exe, ["-m",model,"--host","127.0.0.1","--port",String(port),"-ngl","0","-t","2","-c","3072","-np","1","--api-key",key],
                 { windowsHide: true, stdio: "ignore" });
    let spawnError;
    proc.on("error", err => { spawnError = err; });
    let ready = false;
    for (let i=0; i<90; i++) {
      if (spawnError || proc.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 500));
      try {
        const r = await fetch(base+"/health", { headers: { Authorization: "Bearer "+key }, signal: AbortSignal.timeout(900) });
        if (r.ok) { ready = true; break; }
      } catch {}
    }
    if (!ready) throw new Error("Lokalny model rozmowy nie wystartował. Sprawdź pamięć RAM i ścieżki do modelu.");
    const provider = createOpenAI({ baseURL: base+"/v1", apiKey: key });
    return await execute(provider.chat("local"));
  } finally {
    proc?.kill();
    busy = false;
  }
}
export async function answer(messages, onDelta) {
  return withModel(async model=>{
    const request = {
      model, maxOutputTokens: 220, temperature: .25, maxRetries: 0,
      system: "Jesteś asystentem polskiego studia filmowego. Odpowiadaj zwięźle po polsku. Pomagasz pomysłami i zmianami ujęć. Nie twierdź, że wykonałeś render. W aplikacji brief można wysłać jako scenopis, obraz, film lub tekst lektora.",
      messages, abortSignal: AbortSignal.timeout(110000)
    };
    let text;
    if(onDelta){
      text="";
      const stream=streamText(request);
      for await(const chunk of stream.fullStream) {
        if(chunk.type==="error") throw new Error("Lokalny model przerwał odpowiedź.");
        if(chunk.type==="text-delta") {text+=chunk.text;onDelta(chunk.text);}
      }
    } else {text=(await generateText(request)).text;}
    if (!text.trim()) throw new Error("Model zwrócił pustą odpowiedź.");
    return text.trim();
  });
}
export async function classify(prompt,hasPlan) {
  return withModel(async model=>{
    const request={
      model, maxOutputTokens:100, temperature:0, maxRetries:0,
      system:"Wskaż jedną operację narzędzia route dla studia. Rysunek lub zdjęcie: txt2img. Pojedynczy klip: video. Pełny film z montażem: copilot. Zaplanowanie reklamy lub storyboard: plan. Głos: voice. Pytanie: ask. Zmiana istniejącego ujęcia: revise.",
      prompt:prompt+"\n"+(hasPlan?"Istnieje scenopis.":"Brak wcześniejszego scenopisu."),
      abortSignal:AbortSignal.timeout(60000)
    };
    const shape=z.object({aspect:z.enum(["auto","square","landscape","portrait"]).default("auto")});
    try {
      const reply=await generateText({...request,tools:{
        generateImage:tool({description:"Generate one image, illustration or photograph",inputSchema:shape}),
        generateVideo:tool({description:"Generate a moving video clip or animate an image",inputSchema:shape}),
        route:tool({description:"Plan, edit or render a film; generate voice, or answer a question",inputSchema:intentTool})
      },toolChoice:"required"});
      const call=reply.toolCalls[0];
      if(call?.toolName==="generateImage") return {mode:"txt2img",tool:call.toolName,aspect:shape.parse(call.input).aspect};
      if(call?.toolName==="generateVideo") return {mode:"video",tool:call.toolName,aspect:shape.parse(call.input).aspect};
      return {mode:intentTool.parse(call?.input).operation,tool:"route"};
    } catch {
      // llama.cpp builds can differ in native tool support. JSON-schema decoding is the same local model.
      const reply=await generateText({...request,output:Output.object({schema:intentTool})});
      return {mode:intentTool.parse(reply.output).operation,tool:"route-schema"};
    }
  });
}
