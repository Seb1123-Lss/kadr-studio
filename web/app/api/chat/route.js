import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { chatInput } from "../../../lib/contracts";
import { coreJSON, denied, failure, localRequest } from "../../../lib/local";
import { answer, classify } from "../../../lib/conversation";

function command(text, hasPlan) {
  if (/(?:zmień|popraw|zamień|przerób|zastąp)/i.test(text) &&
      (hasPlan || /(?:scen\w*|ujęci\w*)/i.test(text))) return "revise";
  if (/^(?:powiedz|przeczytaj|nagraj lektor|nagraj głos)/i.test(text)) return "voice";
  if (/(?:sam\w*|wyłącznie|tylko)\s+(?:nagran\w*\s+)?(?:głos\w*|lektora|audio)\b/i.test(text)) return "voice";
  if (/^(?:narysuj|namaluj|stwórz obraz|wygeneruj (?:obraz|zdjęcie))/i.test(text)) return "txt2img";
  if (/(?:wyeksportuj|zmontuj|wyrenderuj|eksportuj)/i.test(text)) return "copilot";
  if (text.trim().endsWith("?")) return "ask";
  if (/\b(?:scenopis|storyboard|scenariusz|reklam[ęay]|kampani[ęai])\b/u.test(text.toLowerCase()) ||
      /(?:zrób|stwórz|zaplanuj|przygotuj).*?(?:reklam|scenopis|scenariusz|kampani)/iu.test(text)) return "plan";
  return null;
}

async function respond(data, delta) {
  let mode = data.mode==="auto"?command(data.prompt,!!data.plan):data.mode;
  let engine, toolName, aspect;
  if(!mode){
    try {
      const choice=await classify(data.prompt,!!data.plan);
      mode=choice.mode; toolName=choice.tool; aspect=choice.aspect;
      engine="Router intencji · Vercel AI SDK · llama.cpp CPU";
    } catch {
      mode=/klip|wideo|animacj/i.test(data.prompt)?"video":"plan";
      engine="Lokalne reguły · model nie zwrócił poprawnej decyzji";
    }
  }
  if(mode==="ask"){
    const text=await answer([...data.history,{role:"user",content:data.prompt}],delta);
    return {text,streamed:!!delta,engine:"Vercel AI SDK · llama.cpp CPU"};
  }
  if(mode==="revise"){
    if(!data.plan?.shots?.length) throw new Error("Wczytaj gotowy scenopis i podaj numer ujęcia do zmiany.");
    const changed=await coreJSON("/api/revise",{plan:data.plan,instruction:data.prompt});
    return {text:"Zmieniono ujęcie "+changed.shot_index+". Kolejny montaż użyje tej wersji.",plan:changed.plan,engine};
  }
  const params={prompt:data.prompt};
  const cloud=/\b(flux|kling)\b/i.exec(data.prompt)?.[1].toLowerCase();
  if(cloud) {mode=cloud==="flux"?"txt2img":"video";params.provider=cloud;}
  if(mode==="voice") params.text=data.prompt.replace(/^(?:powiedz|przeczytaj)\s*[:–-]?\s*/i,"");
  if(mode==="copilot"&&data.plan) params.plan=data.plan;
  if(["txt2img","video","copilot","plan"].includes(mode)){
    if(/1\s*:\s*1|kwadrat/i.test(data.prompt)||aspect==="square"){params.width=512;params.height=512;}
    else if(/9\s*:\s*16|pionow/i.test(data.prompt)||aspect==="portrait"){params.width=360;params.height=640;}
    else if(/16\s*:\s*9|poziom/i.test(data.prompt)||aspect==="landscape"){params.width=640;params.height=360;}
  }
  const inputs=data.reference&&["plan","copilot","video"].includes(mode)?{image:data.reference}:{};
  if(data.reference&&!Object.keys(inputs).length) throw new Error("Dla referencji wybierz scenopis, montaż lub wideo; narzędzia edycji obrazu znajdziesz w inspektorze.");
  const request={op:mode,params,inputs,request_id:data.requestId};
  toolName=toolName||(mode==="txt2img"?"generateImage":mode==="video"?"generateVideo":mode);
  if(cloud){
    const quote=await coreJSON("/api/quote",request);
    return {text:quote.name+" · szacunek "+quote.usd+" USD. Płatny render wymaga potwierdzenia w Edytorze i eksporcie.",engine,toolName};
  }
  const job=await coreJSON("/api/jobs",request);
  let text="Zlecenie trafiło do lokalnej kolejki.";
  if(data.archive){
    try{await coreJSON("/api/archive",{id:job.id,confirm:true});text+=" Zapisano dyspozycję prywatnej kopii.";}
    catch(err){text+=" Kopia: "+err.message;}
  }
  return {text,job,engine,toolName};
}

export async function POST(request) {
  if(!localRequest(request))return denied();
  try {
    const body=await request.json();
    if(!Array.isArray(body.messages)){
      const result=await respond(chatInput.parse(body));
      return Response.json(result);
    }
    const history=body.messages.slice(-7).map(m=>({role:m.role,content:(m.parts||[]).filter(p=>p.type==="text").map(p=>p.text).join("")}));
    const last=history.pop();
    if(last?.role!=="user")throw new Error("Brak wiadomości użytkownika.");
    const data=chatInput.parse({...body,prompt:last.content,history:history.map(m=>({...m,content:m.content.slice(0,1500)}))});
    const stream=createUIMessageStream({execute:async({writer})=>{
      const id=crypto.randomUUID();
      writer.write({type:"start"});writer.write({type:"text-start",id});
      try {
        const result=await respond(data,delta=>writer.write({type:"text-delta",id,delta}));
        if(!result.streamed)writer.write({type:"text-delta",id,delta:result.text});
        writer.write({type:"text-end",id});
        if(result.job){
          const toolCallId=crypto.randomUUID(), toolName=result.toolName||result.job.op;
          writer.write({type:"tool-input-available",toolCallId,toolName,input:{prompt:data.prompt}});
          writer.write({type:"tool-output-available",toolCallId,output:{jobId:result.job.id,status:result.job.status}});
        }
        writer.write({type:"data-kadr",data:{job:result.job?.id,engine:result.engine,plan:result.plan}});
      } catch(err) {
        writer.write({type:"text-delta",id,delta:err.message||"Polecenie nie powiodło się."});
        writer.write({type:"text-end",id});writer.write({type:"data-kadr",data:{error:true}});
      }
      writer.write({type:"finish"});
    }});
    return createUIMessageStreamResponse({stream});
  } catch(err){return failure(err);}
}
