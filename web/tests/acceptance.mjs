// Run against the live loopback studio: node tests/acceptance.mjs
// Only exercises a local voice job. No external service or credentials are used.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const base = "http://127.0.0.1:7877";
const headers = {"Content-Type":"application/json","X-Kadr-Request":"studio"};
const sleep = ms => new Promise(r=>setTimeout(r,ms));
const post = (path, body, add={}) => fetch(base+path,{method:"POST",headers:{...headers,...add},body:JSON.stringify(body)});
assert.match(await (await fetch(base)).text(), /Kadr/);
const denied=await post("/api/chat",{},{Origin:"https://example.invalid"});
assert.equal(denied.status,403);
const status=await (await fetch(base+"/api/storage")).json();
assert.equal(typeof status.configured,"boolean");
const requestId=randomUUID();
const request={requestId,mode:"voice",messages:[{role:"user",id:randomUUID(),parts:[{type:"text",text:"Próba dźwięku."}]}]};
const response=await post("/api/chat",request);
assert.equal(response.status,200);
assert.match(response.headers.get("content-type")||"",/text\/event-stream/);
const raw=await response.text();
const events=raw.split("\n").filter(line=>line.startsWith("data: {")).map(line=>JSON.parse(line.slice(6)));
const event=events.find(e=>e.type==="tool-output-available");
assert.match(event?.output?.jobId||"",/^[a-f0-9]{32}$/);
const id=event.output.jobId;
const duplicate=await (await post("/api/chat",{requestId,mode:"voice",prompt:"Próba dźwięku."})).json();
assert.equal(duplicate.job.id,id);
let job;
for(let i=0;i<240;i++){
  job=await (await fetch(base+"/api/core/api/jobs/"+id)).json();
  if(!["running","queued"].includes(job.status))break;
  await sleep(1500);
}
assert.equal(job.status,"done",job.error);
const audio=job.result.files.find(f=>f.endsWith(".wav"));
assert.ok(audio);
const file=await fetch(base+"/api/core/media/"+id+"/"+encodeURIComponent(audio),{headers:{Range:"bytes=0-43"}});
assert.equal(file.status,206);
assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0,4).toString(),"RIFF");
console.log(JSON.stringify({result:"PASS",checks:["strona","ochrona pochodzenia","Supabase status","useChat SSE","narzędzie","idempotencja","kolejka","Piper WAV","odczyt zakresu"],job:id}));
