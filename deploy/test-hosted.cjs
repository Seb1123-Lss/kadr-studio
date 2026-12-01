/* Run with Node, PGlite and TypeScript. The Auth, Storage, payment and fal HTTP boundaries are simulated. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {execFileSync}=require("node:child_process");
const Module = require("node:module");
const {randomUUID} = require("node:crypto");
const {PGlite} = require(process.env.KADR_PGLITE_MODULE || "@electric-sql/pglite");
const ts = require(process.env.KADR_TYPESCRIPT_MODULE || "typescript");
const base = path.resolve(__dirname,"..");
const db = new PGlite();
const users = [randomUUID(),randomUUID(),randomUUID(),randomUUID()];
const owner = users[0];
const bucket = new Map();
let privateBucket=true, submitMode="ok", statusValue="IN_QUEUE", submits=0;
let mediaMode="ok", signatures=0;
function fixtureMedia(){
  let ffmpeg=process.env.KADR_FFMPEG || "ffmpeg";
  if(!process.env.KADR_FFMPEG){
    try {execFileSync(ffmpeg,["-version"],{stdio:"ignore"});}
    catch {
      ffmpeg=execFileSync(process.env.KADR_PYTHON || "python",[
        "-c","import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())"
      ],{encoding:"utf8"}).trim();
    }
  }
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),"kadr-hosted-test-"));
  const file=path.join(folder,"film.mp4");
  try{
    const common=["-nostdin","-v","error","-f","lavfi","-i","color=blue:s=32x32:r=2:d=5","-an","-threads","1"];
    const photo=execFileSync(ffmpeg,[...common,"-frames:v","1","-c:v","mjpeg","-f","image2pipe","pipe:1"],{timeout:30000});
    execFileSync(ffmpeg,[...common,"-c:v","libx264","-pix_fmt","yuv420p","-movflags","+faststart",file],{timeout:30000});
    return {photo,movie:fs.readFileSync(file)};
  }finally{
    if(fs.existsSync(file))fs.unlinkSync(file);
    fs.rmdirSync(folder);
  }
}
const provider = randomUUID();
const log = [];
function ok(name) { log.push(name); console.log("PASS",name); }
const q = (sql, ...params)=>db.query(sql,params);
const json = (out,status=200)=>Response.json(out,{status});
const read = async (r)=>({code:r.status,data:await r.json()});

async function main(){
  const {photo,movie}=fixtureMedia();
  await db.exec("create schema auth; create table auth.users(id uuid primary key); create role anon; create role authenticated; create role service_role bypassrls; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]); create table storage.objects(bucket_id text); alter table storage.objects enable row level security;");
  for (const migration of ["credits.sql","free-only.sql","customer-access.sql"]) {
    await db.exec(fs.readFileSync(path.join(base,"deploy",migration),"utf8"));
  }
  for (const u of users) await q("insert into auth.users values ($1)",u);
  const grant=(u,n)=>q("select public.kadr_settle_purchase($1,$2,$3,100,'pln',$4)",u,
    "cs_live_"+randomUUID().replaceAll("-",""),"pi_"+randomUUID().replaceAll("-",""),n);
  const funds=async u=>(await q("select public.kadr_customer_balance($1) as balance",u)).rows[0].balance;
  const checkoutCalls=[];
  let paymentAvailable=true;
  const paymentFixture={
    offer:()=>paymentAvailable ? {amount:100,currency:"pln",credits:10} : null,
    createCheckout:async(user,id)=>{checkoutCalls.push({user,id});return {url:"https://checkout.stripe.com/example"};}
  };
  const file=path.join(base,"web/lib/hosted.ts");
  const source=ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod=new Module(file); const realRequire=mod.require.bind(mod);
  mod.require=x=>x==="server-only"?{}:x==="./purchases"?paymentFixture:realRequire(x); mod._compile(source,file); const handler=mod.exports.hosted;
  const c=users[2], d=users[3]; const issued=new Map([["token-a",c],["token-b",d],["owner",owner]]);
  Object.assign(process.env,{KADR_HOSTED_ENABLED:"1",SUPABASE_URL:"https://project.test",SUPABASE_ANON_KEY:"sb_publishable_test",SUPABASE_SERVICE_ROLE_KEY:"sb_secret_test-private-only",FAL_KEY:"test-fal-only"});
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  delete process.env.SUPABASE_SECRET_KEY;
  async function mockFetch(raw, init={}){
    const u=new URL(raw), headers=new Headers(init.headers), b=typeof init.body==="string"?JSON.parse(init.body):{};
    if(u.host==="queue.fal.run"){
      assert.equal(headers.get("authorization"),"Key test-fal-only");
      if(init.method==="POST"){submits++;
        if(u.pathname==="/fal-ai/flux-pro/v1.1"){
          assert.equal(b.num_images,1);assert.deepEqual(b.image_size,{width:512,height:512});assert.equal(b.output_format,"jpeg");
        }else{
          assert.equal(u.pathname,"/fal-ai/kling-video/v3/standard/text-to-video");
          assert.deepEqual(b,{prompt:"obrót czerwonego buta",duration:"5",aspect_ratio:"16:9",generate_audio:false,enable_safety_checker:true});
        }
        if(submitMode==="unknown")throw new Error("simulated lost receipt");
        if(submitMode==="reject")return json({},422);
        return json({request_id:provider});
      }
      const isVideo=u.pathname.startsWith("/fal-ai/kling-video/requests/"+provider);
      assert.ok(isVideo || u.pathname.startsWith("/fal-ai/flux-pro/requests/"+provider));
      return u.pathname.endsWith("/status")?json({status:statusValue}):isVideo?
        json({video:{url:"https://storage.googleapis.com/falserverless/test/result.mp4"}}):json({images:[{url:"https://v3.fal.media/test/result.jpg"}]});
    }
    if(u.host==="v3.fal.media" || u.host==="storage.googleapis.com"){
      assert.equal(headers.get("authorization"),null);
      const video=u.host==="storage.googleapis.com";
      const headersOut={"content-type":video?"video/mp4":"image/jpeg"};
      if(video && mediaMode==="large")headersOut["content-length"]="51000000";
      if(video && mediaMode==="mime")headersOut["content-type"]="image/png";
      return new Response(video && mediaMode!=="invalid"?movie:photo,{headers:headersOut});
    }
    assert.equal(u.origin,"https://project.test");
    if(u.pathname==="/auth/v1/user"){
      const id=issued.get((headers.get("authorization")||"").split(" ")[1]);
      return id?json({id}):json({},401);
    }
    assert.equal(headers.get("apikey"),"sb_secret_test-private-only"); assert.equal(headers.get("authorization"),null);
    if(u.pathname.startsWith("/storage/v1/bucket/"))return json({public:!privateBucket,file_size_limit:50331648,allowed_mime_types:["image/jpeg","video/mp4"]});
    if(u.pathname.startsWith("/storage/v1/object/sign/")){
      const key=u.pathname.split("/sign/")[1]; assert.ok(bucket.has(key));signatures++;return json({signedURL:"/object/sign/"+key+"?token=short"});
    }
    if(u.pathname.startsWith("/storage/v1/object/")){
      bucket.set(u.pathname.split("/object/")[1],{content:Buffer.from(init.body),type:headers.get("content-type")});return json({Key:"stored"});
    }
    try {
      if(u.pathname.startsWith("/rest/v1/rpc/")){
        const fn=u.pathname.split("/").at(-1);
        const args=["kadr_customer_balance","kadr_payment_review"].includes(fn)?[b.p_user]:fn==="kadr_customer_reserve"?[b.p_user,b.p_request,b.p_prompt,b.p_op,b.p_expected_credits]:fn==="kadr_update"?
          [b.p_user,b.p_job,b.p_next,b.p_provider||null,b.p_path||null,b.p_error||null]:[b.p_user,b.p_job];
        assert.ok(["kadr_customer_balance","kadr_payment_review","kadr_customer_reserve","kadr_update","kadr_claim_poll"].includes(fn));
        return json((await q("select public."+fn+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") as result",...args)).rows[0].result);
      }
      if(u.pathname.endsWith("/kadr_operator"))return json((await q("select user_id from public.kadr_operator limit 1")).rows);
      if(u.searchParams.get("limit")==="0")return json([]);
      if(u.searchParams.has("or")){
        assert.equal(u.searchParams.get("select"),"id,user_id");
        assert.equal(u.searchParams.get("customer_paid"),"eq.true");
        assert.equal(u.searchParams.get("user_id"),"neq."+owner);
        assert.ok(Number(u.searchParams.get("limit"))<=5);
        return json((await q("select id,user_id from public.kadr_jobs where customer_paid and user_id<>$2 and ((status in ('queued','running') and (next_poll is null or next_poll<=clock_timestamp())) or (status='submitting' and updated_at<clock_timestamp()-interval '90 seconds')) order by next_poll asc nulls first,created_at asc limit $1",Number(u.searchParams.get("limit")),owner)).rows);
      }
      const user=u.searchParams.get("user_id").slice(3);
      if(u.pathname.endsWith("/kadr_wallets"))return json([{balance:await funds(user)}]);
      const id=u.searchParams.get("id")?.slice(3);
      return json((id?await q("select * from public.kadr_jobs where user_id=$1 and id=$2",user,id):
        await q("select * from public.kadr_jobs where user_id=$1 order by created_at desc",user)).rows);
    } catch(e){return json({message:e.message},400);}
  }
  global.fetch=mockFetch;
  const api=(route,token,body)=>handler(new Request("https://app.test/"+route,{method:body?"POST":"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:body?JSON.stringify(body):undefined}),route.split("/")).then(read);
  delete process.env.KADR_CUSTOMER_SALES_ENABLED;
  const buy={requestId:randomUUID(),user_id:owner,credits:999999};
  assert.equal((await api("status","")).data.account_configured,false);
  assert.equal((await api("checkout","token-a",buy)).code,503);
  await q("insert into public.kadr_operator(user_id) values($1)",owner);
  const closed=(await api("status","")).data;
  assert.equal(closed.mode,"owner-local-customers-prepaid");assert.equal(closed.account_configured,true);
  assert.equal(closed.sales_open,false);assert.equal(closed.pack,null);assert.deepEqual(closed.operations,[]);
  assert.deepEqual((await api("account","owner")).data,{role:"owner",balance:0});
  assert.deepEqual((await api("account","token-a")).data,{role:"customer",balance:0});
  assert.equal((await api("checkout","token-a",buy)).code,503);
  assert.equal((await api("jobs","token-a",{})).code,503);
  process.env.KADR_CUSTOMER_SALES_ENABLED="1";
  paymentAvailable=false;
  assert.equal((await api("status","")).data.sales_open,false);
  assert.equal((await api("checkout","token-a",buy)).code,503);paymentAvailable=true;
  assert.equal((await api("checkout","invalid",buy)).code,401);
  assert.equal((await api("checkout","owner",buy)).code,403);
  assert.equal((await api("jobs","owner",{})).code,403);
  assert.equal((await api("checkout","token-a",{requestId:"malformed"})).code,400);
  assert.deepEqual(checkoutCalls,[]);assert.equal(submits,0);
  assert.equal((await api("checkout","token-a",buy)).code,200);
  assert.deepEqual(checkoutCalls,[{user:c,id:buy.requestId}]);
  await q("select public.kadr_grant($1,46,'honorary')",c);
  assert.equal((await api("account","token-a")).data.balance,0);
  ok("Rozdzielenie właściciela, archiwalnych kredytów i klienta, zamknięta sprzedaż, bezpieczna płatność");
  assert.equal((await api("status","")).data.configured,true);
  process.env.SUPABASE_PUBLISHABLE_KEY=process.env.SUPABASE_ANON_KEY;
  process.env.SUPABASE_SECRET_KEY=process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const marketplaceStatus=(await api("status","")).data;
  assert.equal(marketplaceStatus.configured,true);assert.deepEqual(marketplaceStatus.pack,paymentFixture.offer());
  assert.deepEqual(marketplaceStatus.auth,{url:"https://project.test",anonKey:"sb_publishable_test"});
  ok("Konfiguracja przez klucze Vercel Marketplace i poprzednie nazwy zmiennych");
  const order={op:"txt2img",prompt:"czerwony but",confirm:true,expected_credits:4,request_id:randomUUID()};
  assert.equal((await api("jobs","invalid")).code,401);
  assert.equal((await api("jobs","token-a",order)).code,402); assert.equal(submits,0);
  await grant(c,36,"http");await grant(d,8,"other");
  privateBucket=false;assert.equal((await api("status","")).data.configured,false);assert.equal((await api("jobs","token-a",order)).code,503);assert.equal(submits,0);privateBucket=true;
  assert.equal((await api("jobs","token-a",{...order,confirm:false})).code,400);
  const calls=await Promise.all([api("jobs","token-a",order),api("jobs","token-a",order)]);
  const accepted=calls.find(r=>r.data.job.status==="queued");
  assert.ok(accepted);assert.equal(submits,1);assert.equal(await funds(c),32);const id=accepted.data.job.id;
  assert.equal((await api("jobs/"+id,"token-b")).code,404);
  assert.equal((await api("jobs","token-b")).data.jobs.length,0);
  statusValue="COMPLETED";const done=await api("jobs/"+id,"token-a");
  assert.equal(done.data.job.status,"done");assert.match(done.data.job.result_url,/kadr-results\/.*token=short$/);
  assert.equal(bucket.size,1);assert.equal(submits,1);
  assert.ok(!JSON.stringify(done).includes("sb_secret_test-private-only"));
  ok("Pełny kontrakt HTTP z symulowanym fal/Auth/Storage, prywatny zapis i podpisany link");
  submitMode="unknown";const lost={...order,request_id:randomUUID()};
  assert.equal((await api("jobs","token-a",lost)).data.job.status,"uncertain");
  assert.equal((await api("jobs","token-a",lost)).data.job.status,"uncertain");
  assert.equal(submits,2);assert.equal(await funds(c),28);
  submitMode="reject";const rejected=await api("jobs","token-a",{...order,request_id:randomUUID()});
  assert.equal(rejected.data.job.status,"failed");assert.equal(await funds(c),28);
  ok("Utracone potwierdzenie bez ponownego wysłania, jednoznaczna odmowa zwraca kredyty");
  submitMode="ok";const film={op:"txt2video",prompt:"obrót czerwonego buta",request_id:randomUUID(),confirm:true,expected_credits:42};
  const offers=(await api("status","")).data.operations;
  assert.equal(offers.find(o=>o.op==="txt2video").cost_usd,0.42);
  assert.equal((await api("jobs","token-a",{...film,expected_credits:4})).code,400);
  assert.equal((await api("jobs","token-a",film)).code,402);
  const beforeVideo=submits;await grant(c,84,"video test");
  const requests=await Promise.all(Array.from({length:6},()=>api("jobs","token-a",film)));
  const video=requests.find(r=>r.data.job?.status==="queued").data.job;
  assert.equal(submits,beforeVideo+1);assert.equal(video.credits,42);assert.equal(await funds(c),70);
  assert.equal((await api("jobs","token-a",{...order,request_id:film.request_id,prompt:film.prompt})).code,409);
  assert.equal((await api("jobs/"+video.id,"token-b")).code,404);
  await assert.rejects(q("select public.kadr_update($1,$2,'done',null,$3)",c,video.id,c+"/"+video.id+".jpg"),/invalid_path/);
  assert.equal((await api("jobs","token-b")).data.jobs.length,0);
  ok("Kling 5 s bez audio: wycena 42, zgoda, izolacja, pojedynczy debet i jedno wysłanie przy sześciu ponowieniach");
  for(const invalid of ["invalid","mime","large"]){
    mediaMode=invalid;await q("update public.kadr_jobs set next_poll=null where id=$1",video.id);
    assert.equal((await api("jobs/"+video.id,"token-a")).code,503);
    assert.equal(bucket.size,1);
  }
  mediaMode="ok";await q("update public.kadr_jobs set next_poll=null where id=$1",video.id);
  const beforeSigning=signatures;
  const collection=await mod.exports.collectHostedPending(99);
  assert.equal(collection.completed,1);assert.equal(signatures,beforeSigning);
  assert.deepEqual(Object.keys(collection).sort(),["checked","completed","failed","pending"]);
  const videoDone=(await api("jobs/"+video.id,"token-a")).data.job;
  assert.equal(videoDone.status,"done");assert.ok(videoDone.result_url.includes(video.id+".mp4?token="));
  const stored=bucket.get("kadr-results/"+c+"/"+video.id+".mp4");
  assert.deepEqual(stored.content,movie);assert.equal(stored.type,"video/mp4");assert.equal(submits,beforeVideo+1);
  assert.equal(await funds(c),70);assert.equal((await api("jobs/"+video.id,"token-b")).code,404);
  ok("Weryfikacja MP4, typu MIME i rozmiaru; odbiór w tle bez podpisania, prywatne odtwarzanie przez właściciela");
  await q("select public.kadr_hold_payment((select payment_id from public.kadr_purchases where user_id=$1 limit 1),'evt_dispute','dispute')",c);
  assert.equal((await api("account","token-a")).data.balance,0);
  assert.equal((await api("jobs","token-a",{...order,request_id:randomUUID()})).code,403);
  assert.equal((await api("checkout","token-a",{requestId:randomUUID()})).code,403);
  assert.equal(checkoutCalls.length,1);assert.equal(submits,beforeVideo+1);
  const archived=randomUUID();
  await q("insert into public.kadr_jobs(id,user_id,request_id,op,prompt,credits,status,provider_id) values($1,$2,$3,'txt2img','archiwum',4,'queued',$4)",archived,owner,randomUUID(),provider);
  delete process.env.KADR_CUSTOMER_SALES_ENABLED;
  assert.equal((await api("jobs/"+archived,"owner")).data.job.status,"queued");
  assert.equal((await mod.exports.collectHostedPending()).checked,0);
  ok("Spór blokuje zakupy i generowanie; kolejka pomija prywatne zadania właściciela");
  console.log(JSON.stringify({passed:log.length,engine:"PGlite PostgreSQL",external_http:"simulated",real_paid_requests:0}));
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.close());
