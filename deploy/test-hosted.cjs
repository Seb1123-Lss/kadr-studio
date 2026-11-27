/* Run with Node, PGlite and TypeScript. Only the Auth, Storage and fal HTTP boundaries are simulated. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const {randomUUID} = require("node:crypto");
const {PGlite} = require(process.env.KADR_PGLITE_MODULE || "@electric-sql/pglite");
const ts = require(process.env.KADR_TYPESCRIPT_MODULE || "typescript");
const base = path.resolve(__dirname,"..");
const db = new PGlite();
const users = [randomUUID(),randomUUID(),randomUUID(),randomUUID()];
const owner = users[0], other = users[1];
const bucket = new Map();
let privateBucket=true, submitMode="ok", statusValue="IN_QUEUE", submits=0;
const provider = randomUUID();
const log = [];
function ok(name) { log.push(name); console.log("PASS",name); }
const q = (sql, ...params)=>db.query(sql,params);
const json = (out,status=200)=>Response.json(out,{status});
const read = async (r)=>({code:r.status,data:await r.json()});

async function main(){
  await db.exec("create schema auth; create table auth.users(id uuid primary key); create role anon; create role authenticated; create role service_role bypassrls; create schema storage; create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]); create table storage.objects(bucket_id text); alter table storage.objects enable row level security;");
  const migration=fs.readFileSync(path.join(base,"deploy/credits.sql"),"utf8").replace(/^\uFEFF/,"");
  await db.exec(migration); await db.exec(migration);
  for (const u of users) await q("insert into auth.users values ($1)",u);
  const grant=(u,n,receipt)=>q("select public.kadr_grant($1,$2,$3)",u,n,receipt);
  const reserve=(u,id,p="test")=>q("select public.kadr_reserve($1,$2,$3) as r",u,id,p);
  const update=(u,id,s)=>q("select public.kadr_update($1,$2,$3) as r",u,id,s);
  const funds=async u=>(await q("select balance from public.kadr_wallets where user_id=$1",u)).rows[0]?.balance || 0;
  await assert.rejects(reserve(owner,randomUUID()),/insufficient_credits/);
  await grant(owner,40,"fixture-1"); await grant(owner,40,"fixture-1");
  assert.equal(await funds(owner),40); await assert.rejects(grant(owner,5,"fixture-1"),/receipt_conflict/);
  ok("Migracja powtarzalna, zerowe saldo i idempotentne doładowanie");
  const rid=randomUUID();
  const together=await Promise.all(Array.from({length:10},()=>reserve(owner,rid)));
  const job=together[0].rows[0].r.job;
  assert.equal(together.filter(e=>e.rows[0].r.dispatch).length,1); assert.equal(await funds(owner),36);
  await assert.rejects(reserve(owner,rid,"inny obraz"),/request_conflict/);
  await assert.rejects(update(other,job.id,"failed"),/not_found/);
  await update(owner,job.id,"uncertain");
  assert.equal((await reserve(owner,rid)).rows[0].r.dispatch,false);
  await update(owner,job.id,"failed"); await update(owner,job.id,"failed"); assert.equal(await funds(owner),40);
  ok("10 jednoczesnych rezerwacji, jeden debet, zgodność treści, jednokrotny zwrot i izolacja właściciela");
  await grant(other,40,"cap");
  for(let i=0;i<5;i++) await reserve(other,randomUUID());
  await assert.rejects(reserve(other,randomUUID()),/rate_limit/);
  assert.equal(await funds(other),20);
  await db.exec("set role authenticated");
  await assert.rejects(reserve(owner,randomUUID()),/permission denied/);
  await assert.rejects(q("select * from public.kadr_wallets"),/permission denied/);
  await db.exec("reset role");
  ok("Limit 5/min i odmowa bezpośredniego dostępu klienta do księgi");
  const file=path.join(base,"web/lib/hosted.ts");
  const source=ts.transpileModule(fs.readFileSync(file,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const mod=new Module(file); const realRequire=mod.require.bind(mod);
  mod.require=x=>x==="server-only"?{}:realRequire(x); mod._compile(source,file); const handler=mod.exports.hosted;
  const c=users[2], d=users[3]; const issued=new Map([["token-a",c],["token-b",d]]);
  Object.assign(process.env,{KADR_HOSTED_ENABLED:"1",SUPABASE_URL:"https://project.test",SUPABASE_ANON_KEY:"sb_publishable_test",SUPABASE_SERVICE_ROLE_KEY:"sb_secret_test-private-only",FAL_KEY:"test-fal-only"});
  async function mockFetch(raw, init={}){
    const u=new URL(raw), headers=new Headers(init.headers), b=typeof init.body==="string"?JSON.parse(init.body):{};
    if(u.host==="queue.fal.run"){
      assert.equal(headers.get("authorization"),"Key test-fal-only");
      if(init.method==="POST"){submits++;assert.equal(b.num_images,1);assert.deepEqual(b.image_size,{width:512,height:512});assert.equal(b.output_format,"jpeg");
        if(submitMode==="unknown")throw new Error("simulated lost receipt");
        if(submitMode==="reject")return json({},422);
        return json({request_id:provider});
      }
      assert.ok(u.pathname.startsWith("/fal-ai/flux-pro/requests/"+provider));
      return u.pathname.endsWith("/status")?json({status:statusValue}):json({images:[{url:"https://v3.fal.media/test/result.jpg"}]});
    }
    if(u.host==="v3.fal.media"){
      assert.equal(headers.get("authorization"),null);
      return new Response(Uint8Array.from([255,216,255,224,0,2,255,217]),{headers:{"content-type":"image/jpeg"}});
    }
    assert.equal(u.origin,"https://project.test");
    if(u.pathname==="/auth/v1/user"){
      const id=issued.get((headers.get("authorization")||"").split(" ")[1]);
      return id?json({id}):json({},401);
    }
    assert.equal(headers.get("apikey"),"sb_secret_test-private-only"); assert.equal(headers.get("authorization"),null);
    if(u.pathname.startsWith("/storage/v1/bucket/"))return json({public:!privateBucket});
    if(u.pathname.startsWith("/storage/v1/object/sign/")){
      const key=u.pathname.split("/sign/")[1]; assert.ok(bucket.has(key));return json({signedURL:"/object/sign/"+key+"?token=short"});
    }
    if(u.pathname.startsWith("/storage/v1/object/")){
      bucket.set(u.pathname.split("/object/")[1],init.body);return json({Key:"stored"});
    }
    try {
      if(u.pathname.startsWith("/rest/v1/rpc/")){
        const fn=u.pathname.split("/").at(-1);
        const args=fn==="kadr_reserve"?[b.p_user,b.p_request,b.p_prompt]:fn==="kadr_update"?
          [b.p_user,b.p_job,b.p_next,b.p_provider||null,b.p_path||null,b.p_error||null]:[b.p_user,b.p_job];
        assert.ok(["kadr_reserve","kadr_update","kadr_claim_poll"].includes(fn));
        return json((await q("select public."+fn+"("+args.map((_,i)=>"$"+(i+1)).join(",")+") as result",...args)).rows[0].result);
      }
      if(u.searchParams.get("limit")==="0")return json([]);
      const user=u.searchParams.get("user_id").slice(3);
      if(u.pathname.endsWith("/kadr_wallets"))return json([{balance:await funds(user)}]);
      const id=u.searchParams.get("id")?.slice(3);
      return json((id?await q("select * from public.kadr_jobs where user_id=$1 and id=$2",user,id):
        await q("select * from public.kadr_jobs where user_id=$1 order by created_at desc",user)).rows);
    } catch(e){return json({message:e.message},400);}
  }
  global.fetch=mockFetch;
  const api=(route,token,body)=>handler(new Request("https://app.test/"+route,{method:body?"POST":"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:body?JSON.stringify(body):undefined}),route.split("/")).then(read);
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
  console.log(JSON.stringify({passed:log.length,engine:"PGlite PostgreSQL",external_http:"simulated",real_paid_requests:0}));
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>db.close());
