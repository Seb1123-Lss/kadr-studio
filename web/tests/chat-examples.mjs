// Integration test of the Polish brief, saved storyboard and a non-destructive single-scene correction.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
const base="http://127.0.0.1:7877";
const headers={"Content-Type":"application/json","X-Kadr-Request":"studio"};
const brief="Zrób 15-sekundową reklamę butów sportowych na TikToka";
const change="Zmień tło w 2. scenie na las";
async function chat(prompt,plan) {
  const response=await fetch(base+"/api/chat",{method:"POST",headers,
    body:JSON.stringify({mode:"auto",requestId:randomUUID(),prompt,plan})});
  const data=await response.json();assert.ok(response.ok,data.error);return data;
}
const start=await chat(brief);
assert.equal(start.job.op,"plan");
const id=start.job.id;
let job=start.job;
for(let i=0;i<600&&["queued","running"].includes(job.status);i++){
  await new Promise(resolve=>setTimeout(resolve,2000));
  job=await (await fetch(base+"/api/core/api/jobs/"+id)).json();
}
assert.equal(job.status,"done",job.error||job.note);
assert.ok(job.result.files.includes("plan.json"));
const plan=await (await fetch(base+"/api/core/media/"+id+"/plan.json")).json();
assert.ok(plan.height>plan.width);
assert.equal(plan.shots.reduce((s,v)=>s+v.seconds,0),15);
const revised=await chat(change,plan);
assert.deepEqual(revised.plan.shots[0],plan.shots[0]);
assert.deepEqual(revised.plan.shots.slice(2),plan.shots.slice(2));
assert.match(revised.plan.shots[1].revision,/las/i);
console.log(JSON.stringify({wynik:"PASS",job:id,sekundy:15,rozmiar:[plan.width,plan.height],ujęcia:plan.shots.length,zmiana:revised.plan.shots[1].revision}));
